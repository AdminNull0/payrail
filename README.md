# Payrail

**A payroll treasury for Cardano teams that can only pay people through vesting streams.**

Payrail is a treasury held in a ContractsLibrary **smart wallet**. Its board signs payroll runs
2-of-3, but even a full quorum cannot move money anywhere except into linear **vesting** streams
for contributors, under a monthly burn cap and a fee cap. Unclaimed salary can only come back to
the treasury. All of this is enforced by validators on chain, not by an app.

Built for the **Cardano DevX Hackathon 2026** with `cardano-init` and ContractsLibrary.

- Live console (preprod): see [Frontend](#frontend)
- Network: **Cardano preprod**
- Team: **Null** (solo) — GitHub [@AdminNull0](https://github.com/AdminNull0), contact admin.null0@proton.me

---

## Why

Startups, DAOs and Catalyst-funded teams keep their runway in one multisig and pay people by hand.
That has three failure modes:

1. A careless or compromised quorum can drain the treasury in one transaction.
2. Contributors carry counterparty risk: promised salary can be withheld.
3. Nobody can read "how many months of runway are left, and what is already committed" from the chain.

Payrail turns the treasury into a rule set: the board decides *who* is paid and *how much*, the
validators decide *how* money may leave.

## How it works

| Layer | Component | Source |
|---|---|---|
| Treasury | `smart_wallet` (NFT identity, M-of-N floor read from Settings) | ContractsLibrary (use) |
| Board | `settings` UTxO holding `WalletConfig { members, threshold }` (2-of-3) | ContractsLibrary (use) |
| Burn cap | `lovelace_spending_period_limit`: at most 400 ADA per 30-day period | ContractsLibrary (use) |
| Fee cap | `fee_cap`: no spend may pay more than 3 ADA in fees | ContractsLibrary (use) |
| Salaries | linear `vesting` streams | ContractsLibrary (use) |
| **Payroll guard** | **`payroll_only`** delegated withdraw-0 script, **new in this project** | `on-chain/validators/payroll_only.ak`, `on-chain/lib/payroll_logic.ak` |

`payroll_only` is written with the library's own withdrawal framework
(`withdrawal.reference_publish` / `reference_withdraw`, the same shape as the reference `fee_cap`)
and reuses its predicates (`checks.sum_at_credential`, `hidden_outflow_logic.no_hidden_outflows`)
and the vesting `VestingDatum` type. It has two actions:

- **`Run`** (every treasury spend): every output at the vesting script must be a well-formed stream
  (inline datum, ADA-only bundle, `locker` = `payroll_only`, beneficiary is neither the treasury nor
  the script, `start_time` no earlier than the transaction's validity start, duration ≥ policy
  minimum, grace before recovery ≥ policy minimum, at most `max_stream` lovelace, output holds the
  scheduled amount); at least one stream is opened; the wallet's net lovelace outflow is fully
  covered by the streams; native assets do not move; no proposals, donations or deposit-taking
  certificates.
- **`Recover`** (after a stream's `recovery_time`): authorizes the vesting `Cancel` only when the
  whole recovered value is deposited back into the treasury in the same transaction. A wallet `Spend`
  can never increase the wallet's value, so `Recover` can never stand in for `Run`.

Why streams are locked by `payroll_only` and not by the treasury: the library's `is_authorized`
satisfies a script credential only when that script runs as a withdraw-0, and the reference smart
wallet has no `withdraw` handler. A treasury-locked stream could never be recovered.

```mermaid
flowchart LR
  B[Board 2-of-3<br/>settings UTxO] -. reference input .-> W
  W[Treasury<br/>smart_wallet + NFT] -- Spend --> V[vesting streams<br/>locker = payroll_only]
  W -. withdraw-0 .-> PO[payroll_only Run]
  W -. withdraw-0 .-> PL[period limit]
  W -. withdraw-0 .-> FC[fee cap]
  V -- Claim --> C[contributor]
  V -- Cancel + payroll_only Recover --> W
```

Spec and threat model: [`spec/payrail.md`](spec/payrail.md).

## Deployed on preprod

Script addresses and policy IDs (from [`off-chain/deployments/preprod.json`](off-chain/deployments/preprod.json)):

| What | Value |
|---|---|
| Treasury address (smart wallet) | `addr_test1wpl07x65rawkrksphyjhlfngpav7ch5h6ncct750hn4na0g5x8p8q` |
| Treasury script hash = NFT policy ID | `7eff1b541f5d61da01b9257fa6680f59ec5e97d4f185fa8fbceb3ebd` (token `5041595241494c` "PAYRAIL") |
| Board settings address | `addr_test1wzykflmm46lyhsvqeypzen0mtpy3u6fr6tls6z9dj958gvcsc30m6` |
| Board settings policy ID | `8964ff7baebe4bc180c9022ccdfb58491e6923d2ff0d08ad91687433` (token `73657474696e6773` "settings") |
| `payroll_only` script hash (new) | `b69d35e65977f386a0ccbc70667c0b4c4d602ae3df48aa1e7423afc4` |
| `lovelace_spending_period_limit` script hash | `fed5b1d42636b606e540600216b98029a2af94e04808e01510456614` |
| `fee_cap` script hash | `8960d3d25fcba7637418ebeb43807184b7d987ca1bc2524c7ac40444` |
| Vesting script hash / address | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` / `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |

Demo policy (short durations so the full cycle fits a live demo): streams ≥ 10 min, 10 min grace
before recovery, ≤ 200 ADA per stream, ≤ 400 ADA per 30-day period, fee ≤ 3 ADA.

### Real transactions

| Step | Transaction |
|---|---|
| Fund wallets and split admin seeds | [`3410c618…dcb9`](https://preprod.cardanoscan.io/transaction/3410c6187ece5408f769a85cc146161072a710dcc17a29d4f4b599fa0945dcb9) |
| Launch board settings (2-of-3) | [`9baa5152…cf61`](https://preprod.cardanoscan.io/transaction/9baa515262d2df7d9be03c8cad131f5b9d2353e39181af17da519833537bcf61) |
| Mint treasury, publish `payroll_only`, period limit, fee cap | [`f3c243ee…77da`](https://preprod.cardanoscan.io/transaction/f3c243ee249864352ef9ac1eee794cfa66a0344893de7d327b03bcfd58af77da) |
| Fund treasury (300 ADA) | [`fcac13b4…6f06`](https://preprod.cardanoscan.io/transaction/fcac13b4a2f981146e90ab502a27bbcd5313b6c285f9b884473009d352fb6f06) |
| Payroll run #1: 100 + 50 ADA streams, signed 2-of-3 | [`171b00e2…29fd`](https://preprod.cardanoscan.io/transaction/171b00e244858135bcc6e2ce61cf5c4588150f723167202d583bf7b8c81829fd) |
| Payroll run #2: 100 + 50 ADA streams, signed 2-of-3 | [`b13cca19…3b91`](https://preprod.cardanoscan.io/transaction/b13cca192a8963cafc70ed47d9c37f83b6953d4adbb2194debbaecfa88cc3b91) |
| Contributor claims vested salary (30.5 ADA) | [`1ee0320f…d1cc`](https://preprod.cardanoscan.io/transaction/1ee0320f4ca23f07d3fa9bc517a68f199a5ff683edeeb9614918081e7cf5d1cc) |
| Unclaimed remainder recovered into the treasury (`Recover`) | [`86a708e6…6cba`](https://preprod.cardanoscan.io/transaction/86a708e677f6a751f39f7a0d959ba1c914d44f95fed1c48cd5af3a82bf806cba) |

**Rejected on purpose.** A plain 50 ADA payout from the treasury to a normal address, signed by
2 of 3 board members, fails script evaluation in `payroll_only` (`b69d35e6…`) and is never
submitted:

```
withdrawal: script evaluation failed: Reward[1] failed: Error evaluated
script: b69d35e65977f386a0ccbc70667c0b4c4d602ae3df48aa1e7423afc4
```

Reproduce with `just -f off-chain/Justfile payrail-attack <address>`.

## Run it

Requirements: the toolchain `cardano-init doctor` lists (Aiken 1.1.24, Node ≥ 22, just, Yaci DevKit
for the devnet E2E on Linux/macOS).

```bash
just build        # on-chain (Aiken) then off-chain (MeshJS)
just test         # Aiken tests, off-chain unit tests, devnet E2E on Yaci DevKit
just frontend     # Payrail console against preprod on http://127.0.0.1:5173
```

### Tests

- `on-chain/validators/payroll_only.ak`: 23 tests (2 accepted runs, 1 accepted recovery, 20 attacks
  rejected: plain payout, outflow larger than streams, foreign locker, wallet-locked stream, stream
  to the treasury itself, backdated start, too short, too little grace, above max, underfunded
  output, native tokens, datum hash, rewritten script state, no stream, unbounded validity,
  treasury donation, partial recovery, recovery without a stream, foreign-stream recovery, and
  `Recover` used as a payout).
- `off-chain/src/payrail.integration.test.ts`: full cycle on Yaci DevKit (board, treasury, funding,
  rejected plain payout, 2-of-3 payroll run, claim, recovery), gated like the scaffold's test on a
  live devnet. It uses a 2-minute validity window because the devnet's short epochs keep the node's
  time horizon only minutes ahead of the tip (a 10-minute window is refused with `PastHorizon`).
- Last full run of `just test` (Linux, Yaci DevKit 0.12): Aiken 30/30, vitest 11/11 including the
  Payrail E2E (50 s) and the scaffold's gift-card E2E (374 s), "All tests passed".

### Operate a treasury (CLI)

Copy `off-chain/.env.example` to `off-chain/.env.local` and set test-wallet mnemonics. Provider:
`INDEXER_URL` (local devnet) > `BLOCKFROST_PROJECT_ID` > public Koios.

```bash
just -f off-chain/Justfile payrail-deploy 300                          # board + treasury + 300 ADA
just -f off-chain/Justfile payrail-payroll <keyHash>:100,<keyHash>:50   # one stream per contributor
just -f off-chain/Justfile payrail-attack <address> 50                  # must be rejected
just -f off-chain/Justfile payrail-claim
just -f off-chain/Justfile payrail-recover
just -f off-chain/Justfile payrail-status
```

## Frontend

`frontend/` is a read-only treasury console: balance, committed salary, burn against the cap,
runway, every open stream drawn as a payslip line advancing with chain time, the on-chain rules
with script hashes, and the activity log with explorer links.

```bash
just frontend
```

The browser only calls two same-origin endpoints (`/api/tip`, `/api/utxos?address=…`) served by the
local server (`frontend/server/chain-api.mjs`), which reads preprod through public Koios or, if you
set `BLOCKFROST_PROJECT_ID` in `frontend/.env.local` (see `frontend/.env.example`), Blockfrost. The
provider key stays server-side; only the deployment's own addresses are served. The same API runs
in a Cloudflare Worker for the hosted copy (`frontend/worker/index.mjs`).

## Repository layout

```
on-chain/      Aiken: payroll_only validator + logic (new), scaffold gift card (generated)
off-chain/     MeshJS: payrail.ts (builders), payrail-cli.ts, tests, deployments/preprod.json
frontend/      Vite + React console and its read-only chain API
devnet/        Yaci DevKit (generated)
spec/          payrail.md (spec + threat model), scaffold gift-card spec
pitch/         business pitch
```

## Prior and third-party work

- Generated by `cardano-init` 0.6.1 (`--contracts-library --devnet yaci`); the first commit is the
  untouched scaffold. The gift-card example is kept as generated. Changes to generated files:
  `on-chain/aiken.toml` (contracts-library-aiken v0.1.0 → v0.2.0 to match the MeshJS package),
  `.env` (`CARDANO_NETWORK=preprod`), `devnet/scripts/devnet-test.sh` (downloads cardano-node on a
  clean machine, unsets `NODE_VERSION`, 600 s first-run readiness window), root `Justfile`
  (`frontend` recipe), `.gitattributes` (LF endings), `off-chain/package.json` (`--no-file-parallelism`,
  so the two devnet suites do not race for the same Yaci faucet UTxO).
- Yaci DevKit's npm CLI runs on Linux and macOS only. On Windows, run the suite in a Linux
  container (e.g. `docker run --rm -v "$PWD:/work" -w /work node:22-bookworm …`) or WSL.
- Uses ContractsLibrary `contracts-library-aiken` v0.2.0 and `@contracts-library/meshjs` 0.2.0
  (pre-release, not audited) and MeshJS 2.0.1. Only the Payrail code is new work for this hackathon:
  `payroll_only.ak`, `payroll_logic.ak`, `payrail.ts`, `payrail-cli.ts`, their tests, and `frontend/`.

## Limitations

- ContractsLibrary is a pre-release and unaudited; so is Payrail. Preprod only.
- ADA-only salaries in this version (stablecoin streams would add an asset allow-list).
- The board admin key can still `Close` the wallet (library design: admin is a wallet parameter).
- Payroll durations in the deployed demo policy are minutes, not months, so the cycle can be shown live.

## License

Apache-2.0, see [LICENSE](LICENSE).
