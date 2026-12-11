//// Payrail — the `payroll_only` withdrawal script's logic.
////
//// A treasury held in a contracts-library smart wallet may only pay people
//// through linear vesting streams (contracts-library `vesting`). Every lovelace
//// that leaves the wallet in a spend must be committed to a well-formed stream
//// created in the same transaction, whose `locker` is the treasury itself, so
//// unclaimed salary can only ever return to the treasury.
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

/// Whether the policy is usable: every bound must be strictly positive.
pub fn policy_valid(policy: PayrollPolicy) -> Bool {
  policy.min_duration > 0 && policy.min_grace > 0 && policy.max_stream > 0
}

/// The finite lower bound of the validity range (the earliest on-chain "now").
fn validity_start(self: Transaction) -> Int {
  expect Finite(start) = self.validity_range.lower_bound.bound_type
  start
}

/// The lovelace a stream output commits to its beneficiary. Fails (rejecting
/// the whole spend) unless the output is a well-formed payroll stream of this
/// treasury: inline vesting datum, `locker` = treasury, ADA-only bundle within
/// `max_stream`, a schedule that starts no earlier than the transaction can
/// execute, lasts at least `min_duration`, leaves `min_grace` before recovery,
/// and an output that actually holds the scheduled lovelace.
pub fn stream_total(
  output: Output,
  wallet: Credential,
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
      datum.locker == wallet,
      datum.beneficiary != wallet,
      datum.start_time >= now,
      datum.end_time - datum.start_time >= policy.min_duration,
      datum.recovery_time - datum.end_time >= policy.min_grace,
      assets.lovelace_of(output.value) >= total,
    }
  total
}

/// Whole-transaction payroll check, run on every wallet spend.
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
  policy: PayrollPolicy,
) -> Bool {
  let now = validity_start(self)
  let wallet_in =
    sum_at_credential(
      list.map(self.inputs, fn(input) { input.output }),
      wallet,
      wallet_token_name,
    )
  let wallet_out = sum_at_credential(self.outputs, wallet, wallet_token_name)
  let outflow = assets.lovelace_of(wallet_in) - assets.lovelace_of(wallet_out)
  let streamed =
    self.outputs
      |> list.filter(
          fn(output) {
            output.address.payment_credential == Script(policy.vesting_hash)
          },
        )
      |> list.foldl(
          0,
          fn(output, acc) { acc + stream_total(output, wallet, policy, now) },
        )
  and {
    no_hidden_outflows(self),
    assets.without_lovelace(wallet_in) == assets.without_lovelace(wallet_out),
    streamed > 0,
    outflow <= streamed,
  }
}
