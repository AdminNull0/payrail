//// Payrail — the `payroll_only` withdrawal script's logic.
////
//// A treasury held in a contracts-library smart wallet may only pay people
//// through linear vesting streams (contracts-library `vesting`).
////
//// - `Run`: every lovelace that leaves the wallet in a spend must be committed
////   to a well-formed stream created in the same transaction.
//// - `Recover`: after a stream's `recovery_time`, its unclaimed remainder can
////   only go back into the treasury.
////
//// The stream's `locker` is this script's own credential, not the wallet's:
//// the library's `is_authorized` satisfies a script credential only when that
//// script runs as a withdraw-0, and the reference smart wallet has no
//// `withdraw` handler, so a wallet-locked stream could never be recovered.
////
//// Pair it with `lovelace_spending_period_limit` (burn cap per period) and
//// `fee_cap` (no ADA burned through fees): this module constrains *where* the
//// money goes, those constrain *how much*.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName}
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal_scripts/hidden_outflow_logic.{
  no_hidden_outflows,
}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

/// The payroll rules baked into one script instance (compile-time parameters).
pub type PayrollPolicy {
  /// Hash of the contracts-library linear vesting validator.
  vesting_hash: ScriptHash,
  /// Minimum `end_time - start_time` of a stream, in ms.
  min_duration: Int,
  /// Minimum `recovery_time - end_time` of a stream, in ms: how long the
  /// beneficiary keeps the right to claim before the treasury can recover.
  min_grace: Int,
  /// Maximum lovelace one stream may commit.
  max_stream: Int,
}

/// Redeemer of the `payroll_only` withdraw-0 invocation.
pub type PayrollAction {
  /// A wallet spend that opens payroll streams.
  Run
  /// Recovery of expired streams' remainders back into the treasury.
  Recover
}

/// Whether the policy is usable: every bound must be strictly positive.
pub fn policy_valid(policy: PayrollPolicy) -> Bool {
  policy.min_duration > 0 && policy.min_grace > 0 && policy.max_stream > 0
}

/// The finite lower bound of the validity range (the earliest on-chain "now").
fn validity_start(self: Transaction) -> Int {
  expect Finite(start) = self.validity_range.lower_bound.bound_type
  start
}

fn at_vesting(output: Output, policy: PayrollPolicy) -> Bool {
  output.address.payment_credential == Script(policy.vesting_hash)
}

/// The lovelace a stream output commits to its beneficiary. Fails (rejecting
/// the whole spend) unless the output is a well-formed payroll stream of this
/// treasury: inline vesting datum, `locker` = this script, a beneficiary other
/// than the treasury or this script, an ADA-only bundle within `max_stream`, a
/// schedule that starts no earlier than the transaction can execute, lasts at
/// least `min_duration`, leaves `min_grace` before recovery, and an output that
/// actually holds the scheduled lovelace.
pub fn stream_total(
  output: Output,
  wallet: Credential,
  own: Credential,
  policy: PayrollPolicy,
  now: Int,
) -> Int {
  expect InlineDatum(raw) = output.datum
  expect datum: VestingDatum = raw
  expect [VestedAsset { policy: asset_policy, name: asset_name, total }] =
    datum.vesting
  expect and {
      asset_policy == "",
      asset_name == "",
      total > 0,
      total <= policy.max_stream,
      datum.locker == own,
      datum.beneficiary != wallet,
      datum.beneficiary != own,
      datum.start_time >= now,
      datum.end_time - datum.start_time >= policy.min_duration,
      datum.recovery_time - datum.end_time >= policy.min_grace,
      assets.lovelace_of(output.value) >= total,
    }
  total
}

fn wallet_totals(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> (assets.Assets, assets.Assets) {
  (
    sum_at_credential(
      list.map(self.inputs, fn(input) { input.output }),
      wallet,
      wallet_token_name,
    ),
    sum_at_credential(self.outputs, wallet, wallet_token_name),
  )
}

/// `Run`: whole-transaction payroll check, run on every wallet spend.
///
/// - no value leaves outside `outputs` (no proposals, donations or
///   deposit-taking certificates);
/// - the wallet's native assets do not move (ADA-only payroll);
/// - every output at the vesting script is a valid stream of this treasury;
/// - at least one stream is created, and the wallet's net lovelace outflow is
///   fully covered by the streams' scheduled totals.
pub fn only_payroll_streams(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  policy: PayrollPolicy,
) -> Bool {
  let now = validity_start(self)
  let own = Script(own_hash)
  let (wallet_in, wallet_out) = wallet_totals(self, wallet, wallet_token_name)
  let outflow = assets.lovelace_of(wallet_in) - assets.lovelace_of(wallet_out)
  let streamed =
    self.outputs
      |> list.filter(fn(output) { at_vesting(output, policy) })
      |> list.foldl(
          0,
          fn(output, acc) {
            acc + stream_total(output, wallet, own, policy, now)
          },
        )
  and {
    no_hidden_outflows(self),
    assets.without_lovelace(wallet_in) == assets.without_lovelace(wallet_out),
    streamed > 0,
    outflow <= streamed,
  }
}

/// `Recover`: authorizes the vesting `Cancel` of streams locked by this script
/// only when everything recovered goes back into the treasury.
///
/// The recovered value is the lovelace of every vesting input whose `locker`
/// is this script. The NFT-bearing wallet UTxO must gain at least that much
/// lovelace in the same transaction (a wallet `Deposit`). Because a wallet
/// `Spend` can never increase the wallet's value, a `Recover` invocation can
/// never stand in for `Run` on a payout.
pub fn recovers_into_treasury(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  policy: PayrollPolicy,
) -> Bool {
  let own = Script(own_hash)
  let recovered =
    self.inputs
      |> list.filter(fn(input) { at_vesting(input.output, policy) })
      |> list.foldl(
          0,
          fn(input, acc) {
            expect InlineDatum(raw) = input.output.datum
            expect datum: VestingDatum = raw
            if datum.locker == own {
              acc + assets.lovelace_of(input.output.value)
            } else {
              acc
            }
          },
        )
  let (wallet_in, wallet_out) = wallet_totals(self, wallet, wallet_token_name)
  and {
    no_hidden_outflows(self),
    recovered > 0,
    assets.lovelace_of(wallet_out) - assets.lovelace_of(wallet_in) >= recovered,
  }
}
