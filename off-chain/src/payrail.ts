import {
  applyParamsToScript,
  type Asset,
  type BuiltTx,
  type Data,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr1,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  cancelParts,
  claimParts,
  type Credential,
  credentialToData,
  feeCapScript,
  launchParts,
  lockParts,
  lovelaceSpendingPeriodLimitScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  slotStart,
  smartWalletScript,
  smartWalletScriptAddress,
  spendingPeriodStateToData,
  type VestingDatum,
  vestingScript,
  vestingScriptAddress,
  walletConfigToData,
  type WalletDatum,
  walletDatumToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import { findValidator } from "./contract.js";

// Payrail: a payroll treasury for Cardano teams.
//
// The treasury is a contracts-library smart wallet whose spends must satisfy
// three delegated withdraw-0 scripts:
//   • payroll_only (this project): money only leaves as linear vesting streams
//     created in the same transaction, locked by payroll_only itself;
//   • lovelace_spending_period_limit (library): a burn cap per fixed period;
//   • fee_cap (library): no ADA burned through fees.
// The board's M-of-N floor lives in a contracts-library Settings UTxO.
// Unclaimed salary can only return to the treasury (payroll_only `Recover`).
//
// Like ./contract.ts, this module has no Node-only dependencies.

export const PLUTUS_VERSION = "V3" as const;

/** Asset name of the treasury's identifying NFT: hex of "PAYRAIL". */
export const WALLET_TOKEN_NAME = "5041595241494c";

export type OutRef = { txHash: string; outputIndex: number };

/** The payroll rules, fixed when the treasury is deployed. */
export type PayrollPolicyConfig = {
  /** Minimum stream duration (ms). */
  minDurationMs: number;
  /** Minimum time between a stream's end and its recovery (ms). */
  minGraceMs: number;
  /** Largest single stream (lovelace). */
  maxStreamLovelace: number;
  /** Burn-cap period (ms), e.g. 30 days. */
  periodMs: number;
  /** Burn cap per period (lovelace). */
  maxPerPeriodLovelace: number;
  /** Largest fee a treasury spend may pay (lovelace). */
  maxFeeLovelace: number;
};

/**
 * Everything needed to re-derive a deployed treasury. Public chain data only
 * (out-refs and key hashes), so it is safe to commit (see deployments/).
 */
export type PayrailDeployment = {
  network: string;
  adminKeyHash: string;
  board: { seedUtxo: OutRef; members: string[]; threshold: number };
  wallet: { seedUtxo: OutRef };
  policy: PayrollPolicyConfig;
};

export type PayrailScripts = {
  board: PlutusScript;
  boardPolicy: string;
  boardAddress: string;
  wallet: PlutusScript;
  walletHash: string;
  walletAddress: string;
  payroll: PlutusScript;
  payrollHash: string;
  period: PlutusScript;
  periodHash: string;
  feeCap: PlutusScript;
  feeCapHash: string;
  vestingHash: string;
  vestingAddress: string;
};

export type ChainProvider = IFetcher & ISubmitter;

/** A payer UTxO as `TxBuilder.readPayer` returns it. */
export type PayerUtxo = Awaited<ReturnType<TxBuilder["readPayer"]>>["utxos"][number];

export const outRefOf = (u: PayerUtxo): OutRef => ({
  txHash: u.txHash,
  outputIndex: u.outputIndex,
});

const keyCred = (hash: string): Credential => ({ kind: "key", hash });

function payrollCompiledCode(): string {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: build the on-chain component first.");
  }
  return findValidator(bundledBlueprint, "payroll_only.withdraw");
}

/** The parameterised payroll_only script for a treasury. */
export function payrollScript(walletHash: string, policy: PayrollPolicyConfig): PlutusScript {
  const vestingHash = resolveScriptHash(vestingScript().code, PLUTUS_VERSION);
  const code = applyParamsToScript(payrollCompiledCode(), [
    credentialToData({ kind: "script", hash: walletHash }),
    WALLET_TOKEN_NAME,
    vestingHash,
    policy.minDurationMs,
    policy.minGraceMs,
    policy.maxStreamLovelace,
  ]);
  return { code, version: PLUTUS_VERSION };
}

/** Derive every script, hash and address of a deployment. Pure. */
export function payrailScripts(d: PayrailDeployment, networkId: 0 | 1): PayrailScripts {
  const admin = keyCred(d.adminKeyHash);
  const board = settingsScript({
    seedUtxo: d.board.seedUtxo,
    proposeAuth: admin,
    applyAuth: admin,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const boardPolicy = resolveScriptHash(board.code, board.version);
  const wallet = smartWalletScript({
    seedUtxo: d.wallet.seedUtxo,
    settingsPolicy: boardPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin,
  });
  const walletHash = resolveScriptHash(wallet.code, wallet.version);
  const walletCred: Credential = { kind: "script", hash: walletHash };
  const payroll = payrollScript(walletHash, d.policy);
  const period = lovelaceSpendingPeriodLimitScript({
    wallet: walletCred,
    walletTokenName: WALLET_TOKEN_NAME,
    interval: d.policy.periodMs,
    maxSpend: d.policy.maxPerPeriodLovelace,
  });
  const feeCap = feeCapScript({
    wallet: walletCred,
    walletTokenName: WALLET_TOKEN_NAME,
    maxFee: d.policy.maxFeeLovelace,
  });
  return {
    board,
    boardPolicy,
    boardAddress: settingsScriptAddress(board, networkId),
    wallet,
    walletHash,
    walletAddress: smartWalletScriptAddress(wallet, networkId),
    payroll,
    payrollHash: resolveScriptHash(payroll.code, payroll.version),
    period,
    periodHash: resolveScriptHash(period.code, period.version),
    feeCap,
    feeCapHash: resolveScriptHash(feeCap.code, feeCap.version),
    vestingHash: resolveScriptHash(vestingScript().code, PLUTUS_VERSION),
    vestingAddress: vestingScriptAddress(networkId),
  };
}

// ---------------------------------------------------------------- decoding

type PJ = {
  constructor?: number | bigint;
  fields?: PJ[];
  int?: number | bigint;
  bytes?: string;
  list?: PJ[];
  map?: { k: PJ; v: PJ }[];
};

const num = (v: PJ | undefined): number => Number(v?.int ?? 0);

/** The period-limit state stored in the treasury datum. */
export type PeriodState = { period: number; accSpend: number };

export type TreasuryState = {
  utxo: UTxO;
  lovelace: bigint;
  period: PeriodState;
};

/** Decode the treasury datum's period-limit state. */
export function decodePeriodState(datumCbor: string, periodHash: string): PeriodState {
  const json = deserializeDatum<PJ>(datumCbor);
  const spenders = json.fields?.[0]?.map ?? [];
  const entry = spenders.find((e) => e.k.bytes === periodHash);
  if (!entry) throw new Error("Treasury datum has no period-limit entry");
  return { period: num(entry.v.fields?.[0]), accSpend: num(entry.v.fields?.[1]) };
}

function credOf(v: PJ | undefined): Credential {
  const hash = v?.fields?.[0]?.bytes ?? "";
  return Number(v?.constructor) === 1 ? { kind: "script", hash } : { kind: "key", hash };
}

/** Decode a vesting UTxO's inline datum into the library's `VestingDatum`. */
export function decodeVestingDatum(datumCbor: string): VestingDatum {
  const json = deserializeDatum<PJ>(datumCbor);
  const [beneficiary, locker, vesting, start, end, recovery] = json.fields ?? [];
  return {
    beneficiary: credOf(beneficiary),
    locker: credOf(locker),
    vesting: (vesting?.list ?? []).map((a) => ({
      policyId: a.fields?.[0]?.bytes ?? "",
      assetName: a.fields?.[1]?.bytes ?? "",
      total: BigInt(a.fields?.[2]?.int ?? 0),
    })),
    startTime: num(start),
    endTime: num(end),
    recoveryTime: num(recovery),
  };
}

// ---------------------------------------------------------------- datum

/** The treasury datum: payroll_only, period limit, fee cap (stateless ones hold 0). */
export function treasuryDatum(s: PayrailScripts, period: PeriodState): WalletDatum {
  return {
    spenders: [
      { scriptHash: s.payrollHash, data: 0 },
      { scriptHash: s.periodHash, data: spendingPeriodStateToData(period) },
      { scriptHash: s.feeCapHash, data: 0 },
    ],
    depositors: [],
  };
}

/** One stream in a payroll run. */
export type StreamRequest = {
  /** Contributor's payment key hash. */
  beneficiaryKeyHash: string;
  lovelace: bigint;
  durationMs: number;
};

/** Redeemer of payroll_only: `Run` = Constr 0 [], `Recover` = Constr 1 []. */
export const RECOVER_REDEEMER: Data = mConStr1([]);

/** The chain's "now": the latest block's time (POSIX ms). */
export async function chainNow(fetcher: IFetcher): Promise<number> {
  // `IFetcher.get` takes a raw provider path: Blockfrost and Yaci serve
  // `blocks/latest`, Koios serves `tip`.
  try {
    const block = await fetcher.get("blocks/latest");
    if (Number.isFinite(Number(block?.time))) return Number(block.time) * 1000;
  } catch {
    // not a Blockfrost-compatible provider
  }
  const tip = await fetcher.get("tip");
  const time = Number(Array.isArray(tip) ? tip[0]?.block_time : tip?.block_time);
  if (!Number.isFinite(time)) throw new Error("Could not read the chain tip time");
  return time * 1000;
}

export type PayrailInput = {
  provider: ChainProvider;
  network: NetworkInput;
  deployment: PayrailDeployment;
  /**
   * Upper bound of a treasury spend's validity window, in ms (default 10 min).
   * A node only converts slots to time up to its forecast horizon: about 1.5
   * days on preprod/mainnet, a few minutes on a Yaci devnet with short epochs.
   */
  validityMs?: number;
};

const DEFAULT_VALIDITY_MS = 600_000;

export class Payrail {
  readonly scripts: PayrailScripts;
  readonly deployment: PayrailDeployment;
  readonly networkId: 0 | 1;
  private readonly provider: ChainProvider;
  private readonly builder: TxBuilder;
  private readonly validityMs: number;

  constructor(input: PayrailInput) {
    this.provider = input.provider;
    this.deployment = input.deployment;
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.scripts = payrailScripts(input.deployment, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.validityMs = input.validityMs ?? DEFAULT_VALIDITY_MS;
  }

  /**
   * Step 1: launch the board Settings UTxO holding the M-of-N floor. Spends
   * `seed` (an admin UTxO) as the one-shot nonce.
   */
  static async launchBoard(args: {
    provider: ChainProvider;
    network: NetworkInput;
    admin: TxWallet;
    adminKeyHash: string;
    seed: PayerUtxo;
    members: string[];
    threshold: number;
  }): Promise<BuiltTx> {
    const builder = new TxBuilder({ network: args.network, provider: args.provider });
    const admin = keyCred(args.adminKeyHash);
    const script = settingsScript({
      seedUtxo: outRefOf(args.seed),
      proposeAuth: admin,
      applyAuth: admin,
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const parts = launchParts({
      script,
      seedUtxo: toMeshUtxo(args.seed),
      datum: {
        current: walletConfigToData({ members: args.members, threshold: args.threshold }),
        next: null,
        nextApply: null,
      },
      applyAuth: admin,
      networkId: networkConfig(args.network).networkId === 1 ? 1 : 0,
      // The default 1.5 ADA is below min-UTxO once the datum holds a 3-member
      // WalletConfig; leave headroom for a larger board.
      minUtxoLovelace: 3_000_000n,
    });
    return builder.build(parts, { payer: args.admin });
  }

  /** Step 2: mint the treasury NFT and publish its three spender scripts. */
  async mintTreasury(admin: TxWallet, seed: PayerUtxo): Promise<BuiltTx> {
    const s = this.scripts;
    const datum = treasuryDatum(s, { period: 0, accSpend: 0 });
    const parts = walletMintParts({
      script: s.wallet,
      walletTokenName: WALLET_TOKEN_NAME,
      seedUtxo: toMeshUtxo(seed),
      datum,
      admin: keyCred(this.deployment.adminKeyHash),
      registerScripts: [s.payroll, s.period, s.feeCap],
      networkId: this.networkId,
    });
    // walletMintParts hardcodes 1.5 ADA on the wallet output (no option), below
    // min-UTxO once the datum lists three delegated scripts. Rebuild that last
    // part, same label/address/datum, with 3 ADA.
    if (parts.length !== 5) throw new Error("Unexpected walletMintParts shape");
    parts[4] = output({
      label: "wallet",
      address: s.walletAddress,
      value: { lovelace: 3_000_000n, [s.walletHash + WALLET_TOKEN_NAME]: 1n },
      datum: { type: "inline", data: walletDatumToData(datum) },
    });
    return this.builder.build(parts, { payer: admin });
  }

  /** The treasury UTxO (the NFT-bearing UTxO at the wallet address). */
  async treasury(): Promise<TreasuryState> {
    const s = this.scripts;
    const utxos = await this.provider.fetchAddressUTxOs(
      s.walletAddress,
      s.walletHash + WALLET_TOKEN_NAME,
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (!utxo) throw new Error(`Treasury not found at ${s.walletAddress}`);
    const lovelace = BigInt(
      utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    return { utxo, lovelace, period: decodePeriodState(utxo.output.plutusData!, s.periodHash) };
  }

  /** The board Settings UTxO (reference input of every treasury spend). */
  async boardUtxo(): Promise<UTxO> {
    const s = this.scripts;
    const utxos = await this.provider.fetchAddressUTxOs(
      s.boardAddress,
      s.boardPolicy + SETTINGS_TOKEN_NAME,
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (!utxo) throw new Error(`Board settings not found at ${s.boardAddress}`);
    return utxo;
  }

  /** Step 3: anyone can fund the treasury (depositors map is empty). */
  async fund(payer: TxWallet, lovelace: bigint): Promise<BuiltTx> {
    const t = await this.treasury();
    return this.builder.build(
      walletDepositParts({
        script: this.scripts.wallet,
        walletUtxo: t.utxo,
        datum: treasuryDatum(this.scripts, t.period),
        deposit: [{ unit: "lovelace", quantity: lovelace.toString() }],
        depositorScripts: [],
      }),
      { payer },
    );
  }

  /**
   * The validity window of a spend: starts at a slot start (so streams can
   * start exactly there) and ends inside the same burn-cap period.
   */
  private async spendWindow(): Promise<{ validFrom: number; validUntil: number; periodEnd: number }> {
    const interval = this.deployment.policy.periodMs;
    const validFrom = slotStart(this.builder, await chainNow(this.provider));
    const periodEnd = (Math.floor(validFrom / interval) + 1) * interval;
    const validUntil = slotStart(this.builder, Math.min(validFrom + this.validityMs, periodEnd));
    return { validFrom, validUntil, periodEnd };
  }

  /** The vesting datum of one payroll stream starting at `start`. */
  streamDatum(req: StreamRequest, start: number): VestingDatum {
    const end = start + req.durationMs;
    return {
      beneficiary: keyCred(req.beneficiaryKeyHash),
      locker: { kind: "script", hash: this.scripts.payrollHash },
      vesting: [{ policyId: "", assetName: "", total: req.lovelace }],
      startTime: start,
      endTime: end,
      recoveryTime: end + this.deployment.policy.minGraceMs,
    };
  }

  /**
   * Step 4: a payroll run. Opens one vesting stream per request in a single
   * treasury spend, signed by board members (`signerKeyHashes`). `payout`
   * overrides the streams with a plain payment, used only to show that the
   * validators reject it.
   */
  async payrollParts(
    streams: StreamRequest[],
    signerKeyHashes: string[],
    payout?: { address: string; lovelace: bigint },
  ): Promise<{ parts: PartEntry[]; datums: VestingDatum[]; validFrom: number }> {
    const s = this.scripts;
    const [t, board, w] = await Promise.all([this.treasury(), this.boardUtxo(), this.spendWindow()]);
    const datums = streams.map((r) => this.streamDatum(r, w.validFrom));
    const total = payout
      ? payout.lovelace
      : streams.reduce((acc, r) => acc + r.lovelace, 0n);
    if (total <= 0n || total > t.lovelace - 2_000_000n) {
      throw new Error(`Treasury holds ${t.lovelace} lovelace; cannot pay ${total}`);
    }
    const samePeriod = t.period.period === w.periodEnd;
    const nextPeriod: PeriodState = {
      period: w.periodEnd,
      accSpend: (samePeriod ? t.period.accSpend : 0) + Number(total),
    };
    const changeAmount: Asset[] = t.utxo.output.amount.map((a) =>
      a.unit === "lovelace" ? { unit: a.unit, quantity: (t.lovelace - total).toString() } : a,
    );
    const spendParts = walletSpendParts({
      script: s.wallet,
      walletUtxo: t.utxo,
      settingsUtxo: board,
      datum: treasuryDatum(s, nextPeriod),
      payoutAddress: payout?.address ?? s.vestingAddress,
      payoutAmount: [{ unit: "lovelace", quantity: total.toString() }],
      changeAmount,
      signers: signerKeyHashes,
      spenderScripts: [s.payroll, s.period, s.feeCap],
      validFrom: w.validFrom,
      validUntil: w.validUntil,
    });
    if (payout) return { parts: spendParts, datums: [], validFrom: w.validFrom };
    // walletSpendParts takes a single payout without a datum (index 5). Swap
    // it for one inline-datum vesting output per stream (lockParts).
    if (spendParts.length !== 7) throw new Error("Unexpected walletSpendParts shape");
    const lockOutputs = datums.map((datum) =>
      lockParts({ datum, networkId: this.networkId }),
    );
    const parts: PartEntry[] = [...spendParts.slice(0, 5), ...lockOutputs, spendParts[6]];
    return { parts, datums, validFrom: w.validFrom };
  }

  async runPayroll(
    payer: TxWallet,
    streams: StreamRequest[],
    signerKeyHashes: string[],
  ): Promise<{ built: BuiltTx; datums: VestingDatum[] }> {
    const { parts, datums } = await this.payrollParts(streams, signerKeyHashes);
    return { built: await this.builder.build(parts, { payer }), datums };
  }

  /**
   * Try a plain (non-stream) payout from the treasury. Expected to fail script
   * evaluation; returns the evaluator's error message. Nothing is submitted.
   */
  async attemptPlainPayout(
    payer: TxWallet,
    address: string,
    lovelace: bigint,
    signerKeyHashes: string[],
  ): Promise<string> {
    const { parts } = await this.payrollParts([], signerKeyHashes, { address, lovelace });
    try {
      await this.builder.build(parts, { payer });
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    throw new Error("A plain payout from the treasury was accepted: payroll_only is not enforced");
  }

  /** The vesting UTxOs (streams) locked by this treasury's payroll_only. */
  async streams(): Promise<{ utxo: UTxO; datum: VestingDatum }[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.scripts.vestingAddress);
    return utxos
      .filter((u) => u.output.plutusData !== undefined)
      .flatMap((u) => {
        try {
          const datum = decodeVestingDatum(u.output.plutusData!);
          return datum.locker.kind === "script" && datum.locker.hash === this.scripts.payrollHash
            ? [{ utxo: u, datum }]
            : [];
        } catch {
          return [];
        }
      });
  }

  /** Step 5: the contributor claims what has vested so far. */
  async claim(contributor: TxWallet, stream: { utxo: UTxO; datum: VestingDatum }): Promise<BuiltTx> {
    const validFrom = slotStart(this.builder, await chainNow(this.provider));
    return this.builder.build(
      claimParts({ vestingUtxo: stream.utxo, datum: stream.datum, validFrom }),
      { payer: contributor },
    );
  }

  /**
   * Step 6: after `recoveryTime`, return a stream's unclaimed remainder to the
   * treasury. payroll_only (`Recover`) authorizes the vesting `Cancel` only
   * because the same transaction deposits it all back into the treasury.
   */
  async recover(payer: TxWallet, stream: { utxo: UTxO; datum: VestingDatum }): Promise<BuiltTx> {
    const s = this.scripts;
    const now = slotStart(this.builder, await chainNow(this.provider));
    if (now < stream.datum.recoveryTime) {
      throw new Error(`Stream is recoverable after ${new Date(stream.datum.recoveryTime).toISOString()}`);
    }
    const t = await this.treasury();
    const remainder = stream.utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0";
    return this.builder.build(
      [
        cancelParts({
          vestingUtxo: stream.utxo,
          datum: stream.datum,
          validFrom: now,
          authorizer: { scriptCbor: s.payroll.code, redeemer: RECOVER_REDEEMER },
        }),
        walletDepositParts({
          script: s.wallet,
          walletUtxo: t.utxo,
          datum: treasuryDatum(s, t.period),
          deposit: [{ unit: "lovelace", quantity: remainder }],
          depositorScripts: [],
        }),
      ],
      { payer },
    );
  }
}
