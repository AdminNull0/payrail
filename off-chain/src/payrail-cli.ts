import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  output,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";

import {
  type ChainProvider,
  chainNow,
  outRefOf,
  Payrail,
  type PayrailDeployment,
  type PayrollPolicyConfig,
} from "./payrail.js";

// Payrail CLI: deploy and operate a treasury on preprod (or a local devnet).
//
//   npx tsx src/payrail-cli.ts deploy [fundAda]
//   npx tsx src/payrail-cli.ts payroll <keyHash>:<ada>[,<keyHash>:<ada>...]
//   npx tsx src/payrail-cli.ts attack <address> <ada>   (plain payout; must be rejected)
//   npx tsx src/payrail-cli.ts claim
//   npx tsx src/payrail-cli.ts recover
//   npx tsx src/payrail-cli.ts status
//
// Secrets come from the environment (off-chain/.env.local, gitignored):
//   MNEMONIC             admin + fee payer
//   BOARD_1_MNEMONIC, BOARD_2_MNEMONIC, BOARD_3_MNEMONIC   board members
//   CONTRIBUTOR_MNEMONIC a contributor that claims a stream
// Provider: INDEXER_URL (Yaci) > BLOCKFROST_PROJECT_ID > public Koios.

for (const path of ["../.env", ".env.local"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const NETWORK = (process.env.CARDANO_NETWORK ?? "preprod") as "preprod" | "preview";
const DEPLOYMENT_FILE = `deployments/${NETWORK}.json`;

/** Demo-sized policy: short streams so the full cycle fits a live demo. */
const DEMO_POLICY: PayrollPolicyConfig = {
  minDurationMs: 10 * 60_000,
  minGraceMs: 10 * 60_000,
  maxStreamLovelace: 200_000_000,
  periodMs: 30 * 24 * 3_600_000,
  maxPerPeriodLovelace: 400_000_000,
  maxFeeLovelace: 3_000_000,
};

type Record = {
  deployment: PayrailDeployment;
  addresses?: { [k: string]: string };
  txs: { step: string; txHash: string; at: string }[];
};

function provider(): ChainProvider {
  const indexer = (process.env.INDEXER_URL ?? "").trim();
  if (indexer) return new YaciProvider(indexer, process.env.YACI_ADMIN_URL);
  const bf = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  if (bf) return new BlockfrostProvider(bf);
  // Network form on purpose: the URL form sends `Authorization: Bearer undefined`
  // when no token is given, which public Koios rejects with 403.
  const token = (process.env.KOIOS_TOKEN ?? "").trim();
  return token ? new KoiosProvider(NETWORK, token) : new KoiosProvider(NETWORK);
}

async function wallet(p: ChainProvider, envVar: string): Promise<{ w: MeshWallet; address: string; keyHash: string }> {
  const words = (process.env[envVar] ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length < 12) throw new Error(`${envVar} is not set (see .env.example)`);
  const w = new MeshWallet({ networkId: 0, fetcher: p, submitter: p, key: { type: "mnemonic", words } });
  await w.init();
  const address = await w.getChangeAddress();
  return { w, address, keyHash: deserializeAddress(address).pubKeyHash };
}

/** Wait until a submitted tx's outputs are queryable through any provider. */
async function waitForTx(p: ChainProvider, txHash: string, timeoutMs = 300_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      // fetchTxInfo works on Blockfrost, Koios and Yaci; Koios' fetchUTxOs by
      // tx hash did not see confirmed transactions reliably.
      const info = await p.fetchTxInfo(txHash);
      if (info && (info as { hash?: string }).hash) return;
    } catch {
      // not indexed yet
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

function load(): Record {
  if (!existsSync(DEPLOYMENT_FILE)) throw new Error(`No ${DEPLOYMENT_FILE}; run deploy first`);
  return JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf-8")) as Record;
}

function save(rec: Record): void {
  mkdirSync("deployments", { recursive: true });
  writeFileSync(DEPLOYMENT_FILE, `${JSON.stringify(rec, null, 2)}\n`);
}

async function send(
  p: ChainProvider,
  rec: Record,
  step: string,
  built: Awaited<ReturnType<Payrail["fund"]>>,
  signers: MeshWallet[],
): Promise<string> {
  await built.sign({ signers });
  await built.submit();
  console.log(`${step}: submitted ${built.txHash}; waiting for confirmation ...`);
  await waitForTx(p, built.txHash);
  rec.txs.push({ step, txHash: built.txHash, at: new Date().toISOString() });
  save(rec);
  console.log(`${step}: confirmed https://${NETWORK}.cardanoscan.io/transaction/${built.txHash}`);
  return built.txHash;
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const p = provider();
  const network: NetworkInput = NETWORK;

  if (cmd === "prepare") {
    // Give each contributor fees + collateral, and split the admin funds into
    // separate UTxOs (the board and the treasury each need a one-shot seed).
    const admin = await wallet(p, "MNEMONIC");
    const contributors = await Promise.all(["CONTRIBUTOR_MNEMONIC", "CONTRIBUTOR_2_MNEMONIC"].map((v) => wallet(p, v)));
    const built = await new TxBuilder({ network, provider: p }).build(
      [
        ...contributors.map((c) => output({ address: c.address, value: { lovelace: 20_000_000n } })),
        output({ address: admin.address, value: { lovelace: 50_000_000n } }),
        output({ address: admin.address, value: { lovelace: 50_000_000n } }),
      ],
      { payer: admin.w },
    );
    await built.sign({ signers: [admin.w] });
    await built.submit();
    await waitForTx(p, built.txHash);
    console.log(`prepare: confirmed https://${NETWORK}.cardanoscan.io/transaction/${built.txHash}`);
    return;
  }

  if (cmd === "deploy") {
    const admin = await wallet(p, "MNEMONIC");
    const board = await Promise.all(["BOARD_1_MNEMONIC", "BOARD_2_MNEMONIC", "BOARD_3_MNEMONIC"].map((v) => wallet(p, v)));
    const { utxos } = await new TxBuilder({ network, provider: p }).readPayer(admin.w);
    const big = utxos.filter((u) => BigInt(u.value.lovelace ?? 0n) >= 5_000_000n);
    if (big.length < 2) throw new Error("Admin wallet needs at least two UTxOs of 5 ADA or more");
    const deployment: PayrailDeployment = {
      network: NETWORK,
      adminKeyHash: admin.keyHash,
      board: { seedUtxo: outRefOf(big[0]!), members: board.map((b) => b.keyHash), threshold: 2 },
      wallet: { seedUtxo: outRefOf(big[1]!) },
      policy: DEMO_POLICY,
    };
    const rec: Record = { deployment, txs: [] };
    save(rec);
    await send(p, rec, "launch-board", await Payrail.launchBoard({
      provider: p, network, admin: admin.w, adminKeyHash: admin.keyHash, seed: big[0]!,
      members: deployment.board.members, threshold: 2,
    }), [admin.w]);
    const payrail = new Payrail({ provider: p, network, deployment });
    const s = payrail.scripts;
    rec.addresses = {
      treasuryAddress: s.walletAddress,
      treasuryPolicyId: s.walletHash,
      boardSettingsAddress: s.boardAddress,
      boardSettingsPolicyId: s.boardPolicy,
      payrollOnlyScriptHash: s.payrollHash,
      periodLimitScriptHash: s.periodHash,
      feeCapScriptHash: s.feeCapHash,
      vestingScriptHash: s.vestingHash,
      vestingAddress: s.vestingAddress,
    };
    save(rec);
    await send(p, rec, "mint-treasury", await payrail.mintTreasury(admin.w, big[1]!), [admin.w]);
    const ada = BigInt(args[0] ?? "300");
    await send(p, rec, "fund-treasury", await payrail.fund(admin.w, ada * 1_000_000n), [admin.w]);
    return;
  }

  const rec = load();
  const payrail = new Payrail({ provider: p, network, deployment: rec.deployment });

  if (cmd === "mint") {
    // Resume a deploy after the board launch: mint with the recorded seed.
    const admin = await wallet(p, "MNEMONIC");
    const { utxos } = await new TxBuilder({ network, provider: p }).readPayer(admin.w);
    const ref = rec.deployment.wallet.seedUtxo;
    const seed = utxos.find((u) => u.txHash === ref.txHash && u.outputIndex === ref.outputIndex);
    if (!seed) throw new Error("The recorded treasury seed UTxO is no longer in the admin wallet");
    await send(p, rec, "mint-treasury", await payrail.mintTreasury(admin.w, seed), [admin.w]);
    return;
  }

  if (cmd === "fund") {
    const admin = await wallet(p, "MNEMONIC");
    const ada = BigInt(args[0] ?? "300");
    await send(p, rec, "fund-treasury", await payrail.fund(admin.w, ada * 1_000_000n), [admin.w]);
    return;
  }

  if (cmd === "payroll") {
    const admin = await wallet(p, "MNEMONIC");
    const [b1, b2] = await Promise.all([wallet(p, "BOARD_1_MNEMONIC"), wallet(p, "BOARD_2_MNEMONIC")]);
    const alias: { [k: string]: string } = {};
    for (const [name, envVar] of [["contributor", "CONTRIBUTOR_MNEMONIC"], ["contributor2", "CONTRIBUTOR_2_MNEMONIC"]] as const) {
      if (process.env[envVar]) alias[name] = (await wallet(p, envVar)).keyHash;
    }
    const streams = (args[0] ?? "").split(",").filter(Boolean).map((entry) => {
      const [who, ada] = entry.split(":");
      return {
        beneficiaryKeyHash: alias[who!] ?? who!,
        lovelace: BigInt(ada ?? "0") * 1_000_000n,
        durationMs: rec.deployment.policy.minDurationMs,
      };
    });
    if (streams.length === 0) throw new Error("usage: payroll <keyHash>:<ada>[,...]");
    console.log(`payroll: building ${streams.length} streams, signed by 2 of 3 board members ...`);
    const { built } = await payrail.runPayroll(admin.w, streams, [b1.keyHash, b2.keyHash]);
    console.log(`payroll: built ${built.txHash} (fee ${built.fee}); signing ...`);
    await send(p, rec, "payroll-run", built, [admin.w, b1.w, b2.w]);
    return;
  }

  if (cmd === "attack") {
    const admin = await wallet(p, "MNEMONIC");
    const [b1, b2] = await Promise.all([wallet(p, "BOARD_1_MNEMONIC"), wallet(p, "BOARD_2_MNEMONIC")]);
    const msg = await payrail.attemptPlainPayout(admin.w, args[0]!, BigInt(args[1] ?? "50") * 1_000_000n, [b1.keyHash, b2.keyHash]);
    console.log("Rejected at script evaluation (nothing was submitted):");
    console.log(msg.slice(0, 2000));
    return;
  }

  if (cmd === "claim") {
    const c = await wallet(p, "CONTRIBUTOR_MNEMONIC");
    const stream = (await payrail.streams()).find((st) => st.datum.beneficiary.hash === c.keyHash);
    if (!stream) throw new Error("No stream for the contributor");
    await send(p, rec, "claim", await payrail.claim(c.w, stream), [c.w]);
    return;
  }

  if (cmd === "recover") {
    const admin = await wallet(p, "MNEMONIC");
    // Chain time, not the local clock: a skewed machine clock must not decide.
    const now = await chainNow(p);
    const stream = (await payrail.streams()).find((st) => st.datum.recoveryTime <= now);
    if (!stream) throw new Error("No stream is past its recovery time yet");
    await send(p, rec, "recover", await payrail.recover(admin.w, stream), [admin.w]);
    return;
  }

  if (cmd === "status") {
    const t = await payrail.treasury();
    const streams = await payrail.streams();
    console.log(JSON.stringify({
      treasuryLovelace: t.lovelace.toString(),
      period: t.period,
      streams: streams.map((st) => ({
        utxo: `${st.utxo.input.txHash}#${st.utxo.input.outputIndex}`,
        beneficiary: st.datum.beneficiary.hash,
        total: st.datum.vesting[0]?.total.toString(),
        remaining: st.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity,
        endTime: new Date(st.datum.endTime).toISOString(),
        recoveryTime: new Date(st.datum.recoveryTime).toISOString(),
      })),
      addresses: rec.addresses,
    }, null, 2));
    return;
  }

  console.log("usage: deploy [ada] | payroll <keyHash>:<ada>,... | attack <address> <ada> | claim | recover | status");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
