import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, TxBuilder, type UTxO, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { outRefOf, Payrail, type PayrailDeployment } from "./payrail.js";

// End-to-end test of the Payrail treasury on a real local devnet (Yaci DevKit),
// gated exactly like the scaffold's gift-card integration test: it runs only
// when INDEXER_URL points at a live devnet and the blueprint is bundled.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Yaci Store reports inline-datum UTxOs with a dataHash that does not match the
// hash of the plutusData bytes it returns, which the MeshJS TxBuilder rejects.
// With an inline datum the hash is redundant (the ledger reads the datum from
// the chain), so drop it and keep the inline datum.
const withoutRedundantDataHash = (utxo: UTxO): UTxO => {
  if (utxo.output.plutusData === undefined || utxo.output.dataHash === undefined) return utxo;
  const { dataHash: _redundant, ...output } = utxo.output;
  return { ...utxo, output };
};

class YaciDevnetProvider extends YaciProvider {
  override async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return (await super.fetchAddressUTxOs(address, asset)).map(withoutRedundantDataHash);
  }

  override async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return (await super.fetchUTxOs(hash, index)).map(withoutRedundantDataHash);
  }
}

async function freshWallet(provider: YaciProvider, fundAda: string[]): Promise<{ wallet: MeshWallet; address: string; keyHash: string }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const ada of fundAda) await provider.addressTopup(address, ada);
  for (let i = 0; i < 60 && (await provider.fetchAddressUTxOs(address)).length < fundAda.length; i++) await wait(1000);
  return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

async function submit(provider: YaciProvider, built: BuiltTx, signers: MeshWallet[]): Promise<string> {
  await built.sign({ signers });
  try {
    await built.submit();
  } catch (error) {
    // MeshJS reports a refusal generically; ask the devnet itself for the
    // ledger's reason so a failing run says why, then fail as before.
    const causes: string[] = [];
    for (let e: unknown = error; e instanceof Error; e = e.cause) causes.push(`${e.name}: ${e.message}`);
    let ledger = "(no signed transaction)";
    if (built.signedTx) {
      const res = await fetch(new URL("tx/submit", indexerUrl.endsWith("/") ? indexerUrl : `${indexerUrl}/`), {
        method: "POST",
        headers: { "Content-Type": "application/cbor" },
        body: Buffer.from(built.signedTx, "hex"),
      });
      ledger = `${res.status} ${await res.text()}`;
    }
    console.error(`submit ${built.txHash} refused (fee ${built.fee}):\n  ${causes.join("\n  ")}\n  ledger: ${ledger}`);
    throw error;
  }
  await waitForTx(provider, built.txHash);
  return built.txHash;
}

(canRun ? describe : describe.skip)("Payrail treasury on a Yaci devnet", () => {
  it("pays only through vesting streams and recovers unclaimed salary", async () => {
    const provider = new YaciDevnetProvider(indexerUrl, adminUrl);
    const admin = await freshWallet(provider, ["10", "5000", "5000"]);
    // Sequential on purpose: Yaci's faucet spends one UTxO per topup, so
    // concurrent topups race for it ("All inputs are spent").
    const b1 = await freshWallet(provider, ["20"]);
    const b2 = await freshWallet(provider, ["20"]);
    const b3 = await freshWallet(provider, ["20"]);
    const alice = await freshWallet(provider, ["10", "20"]);
    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [] },
      provider,
    );

    // 1. Board settings (2-of-3) seeded by one admin UTxO, treasury by another.
    const builder = new TxBuilder({ network, provider });
    const { utxos } = await builder.readPayer(admin.wallet);
    const [boardSeed, walletSeed] = utxos.filter((u) => BigInt(u.value.lovelace ?? 0n) > 1_000_000_000n);
    expect(boardSeed && walletSeed, "admin needs two large UTxOs").toBeTruthy();
    const deployment: PayrailDeployment = {
      network: "devnet",
      adminKeyHash: admin.keyHash,
      board: { seedUtxo: outRefOf(boardSeed!), members: [b1.keyHash, b2.keyHash, b3.keyHash], threshold: 2 },
      wallet: { seedUtxo: outRefOf(walletSeed!) },
      policy: {
        minDurationMs: 20_000,
        minGraceMs: 10_000,
        maxStreamLovelace: 500_000_000,
        periodMs: 2_592_000_000,
        maxPerPeriodLovelace: 1_000_000_000,
        maxFeeLovelace: 3_000_000,
      },
    };
    await submit(
      provider,
      await Payrail.launchBoard({
        provider, network, admin: admin.wallet, adminKeyHash: admin.keyHash, seed: boardSeed!,
        members: deployment.board.members, threshold: 2,
      }),
      [admin.wallet],
    );
    // Yaci's short epochs keep the node's time horizon a few minutes ahead of
    // the tip, so a 10-minute validity window cannot be translated (PastHorizon).
    const payrail = new Payrail({ provider, network, deployment, validityMs: 120_000 });

    // 2-3. Mint the treasury (publishes payroll_only, period limit, fee cap) and fund it.
    await submit(provider, await payrail.mintTreasury(admin.wallet, walletSeed!), [admin.wallet]);
    await submit(provider, await payrail.fund(admin.wallet, 800_000_000n), [admin.wallet]);
    expect((await payrail.treasury()).lovelace).toBeGreaterThanOrEqual(800_000_000n);

    // 4. A plain payout, even with 2-of-3 board signatures, fails evaluation.
    const rejection = await payrail.attemptPlainPayout(admin.wallet, b3.address, 50_000_000n, [b1.keyHash, b2.keyHash]);
    expect(rejection.length).toBeGreaterThan(0);

    // 5. Payroll run: two streams in one transaction, signed by b1 + b2.
    const run = await payrail.runPayroll(
      admin.wallet,
      [
        { beneficiaryKeyHash: alice.keyHash, lovelace: 100_000_000n, durationMs: 20_000 },
        { beneficiaryKeyHash: b3.keyHash, lovelace: 50_000_000n, durationMs: 20_000 },
      ],
      [b1.keyHash, b2.keyHash],
    );
    await submit(provider, run.built, [admin.wallet, b1.wallet, b2.wallet]);
    const streams = await payrail.streams();
    expect(streams.length).toBe(2);
    expect((await payrail.treasury()).period.accSpend).toBe(150_000_000);

    // 6. Alice claims her fully vested stream.
    const aliceStream = streams.find((st) => st.datum.beneficiary.hash === alice.keyHash)!;
    await waitUntil(provider, aliceStream.datum.endTime + 1_000);
    await submit(provider, await payrail.claim(alice.wallet, aliceStream), [alice.wallet]);

    // 7. b3 never claims: after recoveryTime the remainder returns to the treasury.
    const unclaimed = (await payrail.streams()).find((st) => st.datum.beneficiary.hash === b3.keyHash)!;
    const before = (await payrail.treasury()).lovelace;
    await waitUntil(provider, unclaimed.datum.recoveryTime + 1_000);
    await submit(provider, await payrail.recover(admin.wallet, unclaimed), [admin.wallet]);
    expect((await payrail.treasury()).lovelace).toBeGreaterThanOrEqual(before + 50_000_000n);
    expect(await payrail.streams()).toHaveLength(0);
  }, 900_000);
});
