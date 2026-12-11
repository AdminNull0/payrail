# Payrail — pitch

**Payroll treasuries for Cardano teams: the board decides who gets paid, the chain decides how.**

## 1. Problem

Cardano teams are funded in large tranches (Project Catalyst, Intersect-administered treasury
withdrawals, grants, token sales) and then pay contributors by hand from a multisig. That leaves:

- **Drain risk**: one quorum, one transaction, the whole runway.
- **Contributor risk**: salary promised off-chain can be withheld.
- **No accountability**: "how many months of runway, and how much is already committed?" cannot
  be read from the chain, which is exactly what funders and DReps ask for.

## 2. Product

A treasury that **can only pay people through vesting streams**, under a burn cap and a fee cap,
signed M-of-N, where unclaimed salary can only return to the treasury. Live on preprod, built from
ContractsLibrary (`smart_wallet`, `settings`, `vesting`, `lovelace_spending_period_limit`,
`fee_cap`) plus one new restriction script, `payroll_only`, with 23 validator tests.

## 3. Customers

1. Catalyst-funded teams that report milestones and burn to funders.
2. DAOs and committees spending treasury withdrawals that need public, rule-bound payouts.
3. Cardano startups paying contributors in ADA (stablecoins next).

## 4. Business model

| Plan | Price | For |
|---|---|---|
| Open source contracts + CLI | free | teams that self-host |
| Hosted console | 0.25% of value streamed, capped per run | teams without devops |
| Pro | flat monthly: multi-treasury, CSV/accounting export, payroll calendar, notifications | DAOs and funded teams |

Example: a team streaming 50,000 ADA of salaries per month pays 125 ADA/month on the hosted plan.
The contract layer stays free; revenue comes from the operational layer funders and finance leads
actually use (reporting, exports, scheduling).

## 5. Why now / why us

- Streaming payroll is an established category on other chains (Sablier, Superfluid on EVM;
  Streamflow on Solana); none restricts the *treasury itself* to pay only through streams, and
  none runs on Cardano.
- ContractsLibrary just made the building blocks reusable and composable; Payrail is the first
  product-shaped composition of five of them plus a new restriction module.

## 6. Roadmap

1. Stablecoin streams (asset allow-list) and per-contributor caps.
2. DAO script as admin (remove the key admin), board changes through the settings delay.
3. Browser wallet claims (CIP-30) and payroll calendars; audit before mainnet.

## 7. Ask

Support from the ecosystem to audit the composition and pilot with two Catalyst-funded teams on mainnet.
