# Payrail — Specification and threat model

Status: hackathon version (preprod). Contracts: `payroll_only` (new) composed with ContractsLibrary
`smart_wallet`, `settings`, `lovelace_spending_period_limit`, `fee_cap` and linear `vesting`.

## 1. Roles

| Role | Credential | Powers |
|---|---|---|
| Admin | key (smart wallet parameter) | Mint, reconfigure (`UpdatePermissions`), close the treasury |
| Board | 2-of-3 keys in the settings UTxO | Sign every treasury `Spend` (payroll run) |
| Contributor | key (stream `beneficiary`) | Claim the vested part of their stream |
| Anyone | — | Fund the treasury (`depositors` is empty); submit a `Recover` |

## 2. State

- **Treasury UTxO**: NFT `7eff1b54…` + `PAYRAIL` at the smart-wallet address; datum `WalletDatum`
  with three spenders: `payroll_only` (`0`), `lovelace_spending_period_limit`
  (`{ period, acc_spend }`), `fee_cap` (`0`).
- **Board UTxO**: settings NFT; `current = WalletConfig { members: [3 key hashes], threshold: 2 }`.
- **Stream UTxOs**: at the vesting script; inline `VestingDatum` with `locker = Script(payroll_only)`.

## 3. `payroll_only` parameters

`wallet: Credential`, `wallet_token_name`, `vesting_hash`, `min_duration`, `min_grace`, `max_stream`.
Stateless (`Data = 0`). Registration (`publish`) requires positive bounds and the canonical `0`.

## 4. Actions

### Run (redeemer `Constr 0 []`), on every treasury spend

Accept iff all hold (`tx.validity_range.lower_bound` must be finite, call it `now`):

1. `no_hidden_outflows(tx)`: no governance proposals, no treasury donation, no deposit-taking certificate.
2. Native assets in the NFT-bearing wallet UTxOs are unchanged (ADA-only payroll).
3. Every output at `Script(vesting_hash)` is a valid stream, else the whole transaction fails:
   inline `VestingDatum`; bundle `[("", "", total)]` with `0 < total ≤ max_stream`;
   `locker == Script(own_hash)`; `beneficiary ∉ { wallet, Script(own_hash) }`;
   `start_time ≥ now`; `end_time − start_time ≥ min_duration`; `recovery_time − end_time ≥ min_grace`;
   output lovelace ≥ `total`.
4. `Σ total > 0` and the wallet's net lovelace outflow `≤ Σ total`.
5. Its own entry in the wallet datum is `0` on both legs (library `reference_withdraw`).

### Recover (redeemer `Constr 1 []`), authorizes a vesting `Cancel`

Accept iff `no_hidden_outflows(tx)`, the lovelace of vesting inputs locked by `Script(own_hash)` is
`> 0`, and the NFT-bearing wallet gains at least that much lovelace in the same transaction.
The vesting validator itself enforces `now ≥ recovery_time`.

## 5. Invariants

- **P1** Money leaves the treasury only as streams (Run 3–4).
- **P2** A stream cannot be paid out instantly: it starts no earlier than the spend can execute and
  lasts at least `min_duration` (Run 3).
- **P3** Vested salary belongs to the contributor: the locker can only act after `recovery_time`,
  which is at least `min_grace` after `end_time` (Run 3, vesting spec).
- **P4** Unclaimed salary returns only to the treasury (Recover).
- **P5** Burn per 30-day period ≤ cap; fee per spend ≤ cap (library scripts).
- **P6** Every spend needs 2 of 3 board signatures (smart-wallet floor from settings).

## 6. Threat model

| Threat | Defense | Test |
|---|---|---|
| Quorum pays itself or a third party directly | Run 3–4 | `plain_payout_without_stream_is_rejected`; preprod attack rejected at evaluation |
| Spend more than is streamed (side payment) | Run 4 | `outflow_larger_than_streams_is_rejected` |
| Stream locked to an attacker so it can "recover" funds | `locker == own` | `stream_with_foreign_locker_is_rejected` |
| Stream locked to the wallet (unrecoverable funds) | `locker == own` | `stream_locked_by_the_wallet_is_rejected` |
| Backdated or near-zero stream = instant payout | `start ≥ now`, `min_duration` | `backdated_stream_is_rejected`, `too_short_stream_is_rejected` |
| Locker grabs salary right after vesting | `min_grace` | `too_short_grace_is_rejected` |
| Oversized single grant | `max_stream` | `stream_above_max_is_rejected` |
| Datum smuggling (hash, wrong shape) | inline + typed decode | `datum_hash_stream_is_rejected` |
| Unbacked stream (datum promises more than locked) | output ≥ total | `underfunded_stream_output_is_rejected` |
| Native tokens leave via payroll | asset preservation | `native_token_stream_is_rejected` |
| Value leaves outside outputs | `no_hidden_outflows` | `treasury_donation_is_rejected` |
| Script state rewritten | `reference_withdraw` | `rewritten_own_data_is_rejected` |
| Recover used to authorize a payout | wallet must gain | `recover_redeemer_cannot_authorize_a_payout` |
| Partial recovery skimming | gain ≥ recovered | `recover_that_keeps_part_of_the_remainder_is_rejected` |
| Fee burning | library `fee_cap` | library tests |
| Draining over time | library period limit | library tests |

## 7. Out of scope / assumptions

- The admin key can `Close` the wallet and send funds anywhere (ContractsLibrary smart-wallet
  design: admin is a compile-time parameter). Use a script admin (DAO) in production.
- Settings membership changes are trusted (applier = admin key, `apply_delay = 0` in the demo).
- Libraries are pre-release and unaudited.
