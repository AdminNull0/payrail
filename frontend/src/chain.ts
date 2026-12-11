// Read-only chain access for the Payrail console. The browser only calls the
// same-origin `/api/*` endpoints (server/chain-api.mjs), which read preprod
// through public Koios or a server-side Blockfrost project id. Every figure on
// screen comes from these reads; nothing is simulated.

import deployment from "./deployment.json";

export type Deployment = typeof deployment;
export const DEPLOYMENT: Deployment = deployment;
export const EXPLORER = "https://preprod.cardanoscan.io";

/** Plutus data as JSON (Koios `inline_datum.value`, Blockfrost `json_value`). */
export type PJ = {
  constructor?: number;
  fields?: PJ[];
  int?: number | string;
  bytes?: string;
  list?: PJ[];
  map?: { k: PJ; v: PJ }[];
};

export type Utxo = {
  ref: string;
  txHash: string;
  lovelace: bigint;
  units: Record<string, bigint>;
  datum: PJ | null;
};

export type Tip = { time: number; slot: number; height: number; epoch: number; provider: string };

async function api<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(25_000) });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const fetchTip = () => api<Tip>("/api/tip");

type RawUtxo = { ref: string; txHash: string; lovelace: string; units: Record<string, string>; datum: PJ | null };

export async function fetchUtxos(address: string): Promise<Utxo[]> {
  const rows = await api<RawUtxo[]>(`/api/utxos?address=${encodeURIComponent(address)}`);
  return rows.map((u) => ({
    ref: u.ref,
    txHash: u.txHash,
    lovelace: BigInt(u.lovelace),
    units: Object.fromEntries(Object.entries(u.units).map(([k, v]) => [k, BigInt(v)])),
    datum: u.datum,
  }));
}

// ----------------------------------------------------------- decoding

const int = (v: PJ | undefined): number => Number(v?.int ?? 0);

export type Credential = { kind: "key" | "script"; hash: string };
const cred = (v: PJ | undefined): Credential => ({
  kind: Number(v?.constructor) === 1 ? "script" : "key",
  hash: v?.fields?.[0]?.bytes ?? "",
});

export type Stream = {
  ref: string;
  txHash: string;
  beneficiary: Credential;
  total: bigint;
  remaining: bigint;
  start: number;
  end: number;
  recovery: number;
};

export function decodeStream(u: Utxo): Stream | null {
  const f = u.datum?.fields;
  if (!f || f.length < 6) return null;
  const locker = cred(f[1]);
  if (locker.kind !== "script" || locker.hash !== DEPLOYMENT.addresses.payrollOnlyScriptHash) return null;
  const bundle = f[2]?.list ?? [];
  const ada = bundle.find((a) => (a.fields?.[0]?.bytes ?? "") === "" && (a.fields?.[1]?.bytes ?? "") === "");
  return {
    ref: u.ref,
    txHash: u.txHash,
    beneficiary: cred(f[0]),
    total: BigInt(ada?.fields?.[2]?.int ?? 0),
    remaining: u.lovelace,
    start: int(f[3]),
    end: int(f[4]),
    recovery: int(f[5]),
  };
}

export type PeriodState = { periodEnd: number; accSpend: bigint };

export function decodePeriod(u: Utxo): PeriodState {
  const spenders = u.datum?.fields?.[0]?.map ?? [];
  const e = spenders.find((x) => x.k.bytes === DEPLOYMENT.addresses.periodLimitScriptHash);
  return { periodEnd: int(e?.v.fields?.[0]), accSpend: BigInt(e?.v.fields?.[1]?.int ?? 0) };
}

export type Board = { members: string[]; threshold: number };

export function decodeBoard(u: Utxo): Board {
  const current = u.datum?.fields?.[0];
  return {
    members: (current?.fields?.[0]?.list ?? []).map((m) => m.bytes ?? ""),
    threshold: int(current?.fields?.[1]),
  };
}

/** Linear vesting: the amount vested at `now` (contracts-library vesting spec §3.3). */
export function vestedAt(s: Stream, now: number): bigint {
  if (now <= s.start) return 0n;
  if (now >= s.end) return s.total;
  return (s.total * BigInt(Math.floor(now - s.start))) / BigInt(s.end - s.start);
}

export type StreamStatus = "scheduled" | "vesting" | "claimable" | "recoverable";

export function streamStatus(s: Stream, now: number): StreamStatus {
  if (now < s.start) return "scheduled";
  if (now < s.end) return "vesting";
  if (now < s.recovery) return "claimable";
  return "recoverable";
}

export type Snapshot = {
  tip: Tip;
  treasury: Utxo | null;
  period: PeriodState | null;
  board: Board | null;
  streams: Stream[];
};

export async function fetchSnapshot(): Promise<Snapshot> {
  const a = DEPLOYMENT.addresses;
  const nft = a.treasuryPolicyId + "5041595241494c";
  const boardNft = a.boardSettingsPolicyId + "73657474696e6773";
  const [tip, treasuryUtxos, vestingUtxos, boardUtxos] = await Promise.all([
    fetchTip(),
    fetchUtxos(a.treasuryAddress),
    fetchUtxos(a.vestingAddress),
    fetchUtxos(a.boardSettingsAddress),
  ]);
  const treasury = treasuryUtxos.find((u) => (u.units[nft] ?? 0n) === 1n) ?? null;
  const boardUtxo = boardUtxos.find((u) => (u.units[boardNft] ?? 0n) === 1n) ?? null;
  const streams = vestingUtxos
    .map(decodeStream)
    .filter((s): s is Stream => s !== null)
    .sort((x, y) => x.start - y.start);
  return {
    tip,
    treasury,
    period: treasury ? decodePeriod(treasury) : null,
    board: boardUtxo ? decodeBoard(boardUtxo) : null,
    streams,
  };
}

export const ada = (lovelace: bigint, digits = 2): string =>
  (Number(lovelace) / 1_000_000).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

export const short = (hex: string, n = 8): string => (hex.length > n * 2 ? `${hex.slice(0, n)}…${hex.slice(-4)}` : hex);
