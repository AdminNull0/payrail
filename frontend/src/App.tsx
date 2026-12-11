import {
  Activity,
  ArrowUpRight,
  Check,
  Copy,
  Landmark,
  ListOrdered,
  RefreshCw,
  Search,
  ShieldCheck,
  Waves,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ada,
  DEPLOYMENT,
  EXPLORER,
  fetchSnapshot,
  short,
  type Snapshot,
  type Stream,
  streamStatus,
  vestedAt,
} from "./chain";
import { Logo } from "./Logo";

const A = DEPLOYMENT.addresses;
const P = DEPLOYMENT.deployment.policy;

const STEP_LABEL: Record<string, string> = {
  "launch-board": "Board settings launched (2-of-3)",
  "mint-treasury": "Treasury minted, 3 spender scripts published",
  "fund-treasury": "Treasury funded",
  "payroll-run": "Payroll run: vesting streams opened",
  claim: "Contributor claimed vested salary",
  recover: "Expired remainder recovered to treasury",
};

const SECTIONS = [
  { id: "overview", label: "Overview", icon: Landmark },
  { id: "streams", label: "Streams", icon: Waves },
  { id: "policy", label: "Policy", icon: ShieldCheck },
  { id: "activity", label: "Activity", icon: Activity },
] as const;

const days = (ms: number) => Math.round(ms / 86_400_000);
const minutes = (ms: number) => Math.round(ms / 60_000);
const fmtDate = (ms: number) =>
  new Date(ms).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";

function useCopy(): [string | null, (text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback((text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(text);
      window.setTimeout(() => setCopied(null), 1400);
    });
  }, []);
  return [copied, copy];
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, copy] = useCopy();
  return (
    <button type="button" className="icon-btn" onClick={() => copy(value)} aria-label={`Copy ${label}`}>
      {copied === value ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
    </button>
  );
}

// ------------------------------------------------------------ command palette

type Command = { id: string; label: string; hint: string; run: () => void };

function CommandPalette({ open, onClose, commands }: { open: boolean; onClose: () => void; commands: Command[] }) {
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const list = commands.filter((c) => c.label.toLowerCase().includes(q.toLowerCase()));

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      setQ("");
      setActive(0);
      input.current?.focus();
    } else if (!open && d.open) d.close();
  }, [open]);

  const choose = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };

  return (
    <dialog ref={ref} className="palette" onClose={onClose} aria-label="Command palette">
      <div className="palette-input">
        <Search size={16} aria-hidden="true" />
        <input
          ref={input}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") setActive((i) => Math.min(i + 1, list.length - 1));
            if (e.key === "ArrowUp") setActive((i) => Math.max(i - 1, 0));
            if (e.key === "Enter") choose(list[active]);
          }}
          placeholder="Jump to a section or copy an address…"
          aria-label="Search commands"
          aria-activedescendant={list[active] ? `cmd-${list[active]!.id}` : undefined}
          role="combobox"
          aria-expanded="true"
          aria-controls="cmd-list"
        />
        <kbd>Esc</kbd>
      </div>
      <ul id="cmd-list" role="listbox" className="palette-list">
        {list.length === 0 && <li className="palette-empty">No command matches “{q}”.</li>}
        {list.map((c, i) => (
          <li
            key={c.id}
            id={`cmd-${c.id}`}
            role="option"
            aria-selected={i === active}
            className={i === active ? "is-active" : undefined}
            onMouseEnter={() => setActive(i)}
            onClick={() => choose(c)}
          >
            <span>{c.label}</span>
            <span className="palette-hint">{c.hint}</span>
          </li>
        ))}
      </ul>
    </dialog>
  );
}

// ------------------------------------------------------------ stream ledger

function StreamLine({ s, now }: { s: Stream; now: number }) {
  const status = streamStatus(s, now);
  const vested = vestedAt(s, now);
  const claimed = s.total > s.remaining ? s.total - s.remaining : 0n;
  const claimable = vested > claimed ? vested - claimed : 0n;
  const pct = (v: bigint) => (s.total === 0n ? 0 : Number((v * 10_000n) / s.total) / 100);
  const span = s.recovery - s.start;
  const endMark = ((s.end - s.start) / span) * 100;
  return (
    <li className="ledger-row">
      <div className="ledger-meta">
        <span className="mono ledger-who" title={s.beneficiary.hash}>
          {short(s.beneficiary.hash, 6)}
        </span>
        <span className={`tag tag-${status}`}>{status}</span>
      </div>
      <div className="ledger-track" role="img" aria-label={`Vested ${pct(vested)}% of ${ada(s.total)} ADA, claimed ${pct(claimed)}%`}>
        <div className="ledger-window" style={{ inlineSize: `${endMark}%` }}>
          <div className="ledger-vested" style={{ inlineSize: `${pct(vested)}%` }} />
          <div className="ledger-claimed" style={{ inlineSize: `${pct(claimed)}%` }} />
        </div>
        <div className="ledger-grace" style={{ insetInlineStart: `${endMark}%` }} />
      </div>
      <dl className="ledger-figs">
        <div>
          <dt>Total</dt>
          <dd className="num">{ada(s.total)}</dd>
        </div>
        <div>
          <dt>Claimed</dt>
          <dd className="num">{ada(claimed)}</dd>
        </div>
        <div>
          <dt>Claimable now</dt>
          <dd className="num">{ada(claimable)}</dd>
        </div>
        <div>
          <dt>Recoverable from</dt>
          <dd className="num">{fmtDate(s.recovery)}</dd>
        </div>
      </dl>
    </li>
  );
}

// ------------------------------------------------------------ app

export function App() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchedAt, setFetchedAt] = useState(0);
  const [tick, setTick] = useState(0);
  const [palette, setPalette] = useState(false);
  const [, copy] = useCopy();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const s = await fetchSnapshot();
      setSnap(s);
      setFetchedAt(Date.now());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), 60_000);
    return () => window.clearInterval(id);
  }, [load]);

  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Chain time, advanced locally between refreshes (never the raw local clock).
  const now = snap ? snap.tip.time + (Date.now() - fetchedAt) : 0;
  void tick;

  const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

  const commands: Command[] = useMemo(
    () => [
      ...SECTIONS.map((s) => ({ id: `go-${s.id}`, label: `Go to ${s.label}`, hint: "G", run: () => go(s.id) })),
      { id: "copy-treasury", label: "Copy treasury address", hint: "Copy", run: () => copy(A.treasuryAddress) },
      { id: "copy-payroll", label: "Copy payroll_only script hash", hint: "Copy", run: () => copy(A.payrollOnlyScriptHash) },
      { id: "open-treasury", label: "Open treasury on Cardanoscan", hint: "↗", run: () => window.open(`${EXPLORER}/address/${A.treasuryAddress}`, "_blank", "noopener") },
      { id: "refresh", label: "Refresh chain data", hint: "R", run: () => void load() },
    ],
    [copy, load],
  );

  const committed = snap ? snap.streams.reduce((acc, s) => acc + s.remaining, 0n) : 0n;
  const spent = snap?.period && snap.period.periodEnd > now ? snap.period.accSpend : 0n;
  const cap = BigInt(P.maxPerPeriodLovelace);
  const capPct = cap === 0n ? 0 : Math.min(100, Number((spent * 10_000n) / cap) / 100);
  const treasuryAda = snap?.treasury?.lovelace ?? 0n;
  const runway = spent > 0n ? Number(treasuryAda) / Number(spent) : null;
  const txs = DEPLOYMENT.txs;

  return (
    <div className="shell">
      <aside className="sidebar" aria-label="Primary">
        <Logo />
        <nav>
          <ul className="nav">
            {SECTIONS.map(({ id, label, icon: Icon }) => (
              <li key={id}>
                <a href={`#${id}`}>
                  <Icon size={16} aria-hidden="true" />
                  {label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="net-card">
          <span className="eyebrow">Network</span>
          <span className="net-row">
            <span className="dot" aria-hidden="true" /> Cardano preprod
          </span>
          <span className="mono net-sub">{snap ? `block ${snap.tip.height.toLocaleString("en-US")} · epoch ${snap.tip.epoch}` : "connecting…"}</span>
          <span className="mono net-sub">{snap ? `via ${snap.tip.provider}` : " "}</span>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <span className="crumb">
            Treasury <span aria-hidden="true">/</span> <strong>Overview</strong>
          </span>
          <div className="top-actions">
            <button type="button" className="pill" onClick={() => setPalette(true)} aria-label="Open command palette">
              <Search size={14} aria-hidden="true" /> Search <kbd>⌘K</kbd>
            </button>
            <button type="button" className="btn" onClick={() => void load()} disabled={loading} aria-label="Refresh chain data">
              <RefreshCw size={14} aria-hidden="true" className={loading ? "spin" : undefined} /> Refresh
            </button>
          </div>
        </header>

        <main>
          <section id="overview" className="section">
            <p className="eyebrow">[ Fig. 1 — Treasury ]</p>
            <h1 className="lede">
              A treasury that can only pay people through vesting streams.{" "}
              <span className="muted">Every figure below is read live from preprod; the rules are enforced by the validators, not by this page.</span>
            </h1>

            {error && (
              <div className="alert" role="alert">
                <strong>Chain read failed.</strong> {error}. The console shows nothing rather than stale or invented numbers.{" "}
                <button type="button" className="link-btn" onClick={() => void load()}>
                  Retry
                </button>
              </div>
            )}

            <div className="kpis" aria-busy={loading && !snap}>
              <div className="kpi">
                <span className="kpi-label">Treasury balance</span>
                <span className="kpi-value num">{snap ? ada(treasuryAda) : "—"}<small> ADA</small></span>
                <span className="kpi-foot mono">{short(A.treasuryAddress, 10)}</span>
              </div>
              <div className="kpi">
                <span className="kpi-label">Committed to streams</span>
                <span className="kpi-value num">{snap ? ada(committed) : "—"}<small> ADA</small></span>
                <span className="kpi-foot">{snap ? `${snap.streams.length} open stream${snap.streams.length === 1 ? "" : "s"}` : " "}</span>
              </div>
              <div className="kpi">
                <span className="kpi-label">Burn this period</span>
                <span className="kpi-value num">
                  {snap ? ada(spent, 0) : "—"}
                  <small> / {ada(cap, 0)} ADA</small>
                </span>
                <span className="meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={capPct} aria-label="Share of the period burn cap used">
                  <span style={{ inlineSize: `${capPct}%` }} />
                </span>
              </div>
              <div className="kpi">
                <span className="kpi-label">Runway at this burn</span>
                <span className="kpi-value num">
                  {runway === null ? "—" : runway.toFixed(2)}
                  <small> × {days(P.periodMs)} d</small>
                </span>
                <span className="kpi-foot">{runway === null ? "No spend this period yet" : "Treasury ÷ spend this period"}</span>
              </div>
            </div>
          </section>

          <div className="split">
            <section id="streams" className="section">
              <div className="section-head">
                <p className="eyebrow">[ Fig. 2 — Payslip ledger ]</p>
                <span className="legend">
                  <span className="sw sw-vested" aria-hidden="true" /> vested
                  <span className="sw sw-claimed" aria-hidden="true" /> claimed
                  <span className="sw sw-grace" aria-hidden="true" /> grace before recovery
                </span>
              </div>
              {!snap && loading && <div className="skeleton" aria-label="Loading streams" />}
              {snap && snap.streams.length === 0 && (
                <p className="empty">No open streams. Every stream has been claimed or recovered into the treasury.</p>
              )}
              {snap && snap.streams.length > 0 && (
                <ul className="ledger">
                  {snap.streams.map((s) => (
                    <StreamLine key={s.ref} s={s} now={now} />
                  ))}
                </ul>
              )}
            </section>

            <section id="policy" className="section rail">
              <p className="eyebrow">[ Fig. 3 — Rules on chain ]</p>
              <ol className="spec">
                <li>
                  <span className="spec-n mono">01</span>
                  <div>
                    <strong>Pay only through streams.</strong>{" "}
                    <span className="muted">
                      payroll_only rejects any spend whose outflow is not locked in linear vesting streams of at least {minutes(P.minDurationMs)} min, at most {ada(BigInt(P.maxStreamLovelace), 0)} ADA each.
                    </span>
                    <code className="hash">
                      {short(A.payrollOnlyScriptHash, 10)} <CopyButton value={A.payrollOnlyScriptHash} label="payroll_only hash" />
                    </code>
                  </div>
                </li>
                <li>
                  <span className="spec-n mono">02</span>
                  <div>
                    <strong>Burn cap.</strong> <span className="muted">At most {ada(cap, 0)} ADA leaves per {days(P.periodMs)}-day period (contracts-library lovelace_spending_period_limit).</span>
                    <code className="hash">
                      {short(A.periodLimitScriptHash, 10)} <CopyButton value={A.periodLimitScriptHash} label="period limit hash" />
                    </code>
                  </div>
                </li>
                <li>
                  <span className="spec-n mono">03</span>
                  <div>
                    <strong>Fee cap.</strong> <span className="muted">No spend may burn more than {ada(BigInt(P.maxFeeLovelace))} ADA in fees (contracts-library fee_cap).</span>
                    <code className="hash">
                      {short(A.feeCapScriptHash, 10)} <CopyButton value={A.feeCapScriptHash} label="fee cap hash" />
                    </code>
                  </div>
                </li>
                <li>
                  <span className="spec-n mono">04</span>
                  <div>
                    <strong>Board floor.</strong>{" "}
                    <span className="muted">
                      {snap?.board ? `${snap.board.threshold} of ${snap.board.members.length} members` : "M-of-N members"} must sign every payroll run (contracts-library smart_wallet + settings).
                    </span>
                    <code className="hash">
                      {short(A.boardSettingsPolicyId, 10)} <CopyButton value={A.boardSettingsPolicyId} label="board settings policy id" />
                    </code>
                  </div>
                </li>
                <li>
                  <span className="spec-n mono">05</span>
                  <div>
                    <strong>Unclaimed salary comes home.</strong>{" "}
                    <span className="muted">After a {minutes(P.minGraceMs)}-min grace, payroll_only (Recover) only lets a stream be cancelled into the treasury.</span>
                  </div>
                </li>
              </ol>
            </section>
          </div>

          <section id="activity" className="section">
            <div className="section-head">
              <p className="eyebrow">[ Fig. 4 — Activity on preprod ]</p>
              <a className="link" href={`${EXPLORER}/address/${A.treasuryAddress}`} target="_blank" rel="noopener noreferrer">
                Treasury on Cardanoscan <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">
                      <ListOrdered size={14} aria-hidden="true" /> Step
                    </th>
                    <th scope="col">Transaction</th>
                    <th scope="col" className="num">
                      Recorded (UTC)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {txs.map((t) => (
                    <tr key={t.txHash}>
                      <td>{STEP_LABEL[t.step] ?? t.step}</td>
                      <td>
                        <a className="mono link" href={`${EXPLORER}/transaction/${t.txHash}`} target="_blank" rel="noopener noreferrer">
                          {short(t.txHash, 10)} <ArrowUpRight size={12} aria-hidden="true" />
                        </a>
                      </td>
                      <td className="num mono">{t.at.slice(0, 16).replace("T", " ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <footer className="foot">
            Built with cardano-init + ContractsLibrary for the Cardano DevX Hackathon 2026 · Preprod only · Treasury NFT policy <span className="mono">{short(A.treasuryPolicyId, 8)}</span>
          </footer>
        </main>
      </div>

      <CommandPalette open={palette} onClose={() => setPalette(false)} commands={commands} />
    </div>
  );
}
