//// Payrail `payroll_only`: a delegated withdraw-0 spender script for a
//// contracts-library smart wallet, and the `locker` of every payroll stream.
//// Stateless (`Data = 0`). Built on the library's withdrawal framework
//// (`reference_publish` / `reference_withdraw`), following the same shape as
//// the library's reference `fee_cap` validator. The rules live in
//// `payroll_logic`.

use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite, Interval, IntervalBound, NegativeInfinity}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  placeholder,
}
use contracts_library/smart_wallet/types.{WalletDatum}
use contracts_library/smart_wallet/withdrawal
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use payroll_logic.{
  PayrollAction, PayrollPolicy, Recover, Run, only_payroll_streams,
  policy_valid, recovers_into_treasury,
}

validator payroll_only(
  wallet: Credential,
  wallet_token_name: AssetName,
  vesting_hash: ScriptHash,
  min_duration: Int,
  min_grace: Int,
  max_stream: Int,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    let policy =
      PayrollPolicy { vesting_hash, min_duration, min_grace, max_stream }
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(d) { policy_valid(policy) && withdrawal.stateless_data_valid(d) },
    )
  }

  withdraw(action: PayrollAction, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    let policy =
      PayrollPolicy { vesting_hash, min_duration, min_grace, max_stream }
    let rule =
      when action is {
        Run ->
          fn(t) {
            only_payroll_streams(t, wallet, wallet_token_name, own_hash, policy)
          }
        Recover ->
          fn(t) {
            recovers_into_treasury(
              t,
              wallet,
              wallet_token_name,
              own_hash,
              policy,
            )
          }
      }
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Spender,
      rule,
    )
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const wallet_hash: ByteArray =
  #"11111111111111111111111111111111111111111111111111111111"

const own_hash: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

const test_vesting_hash: ByteArray =
  #"33333333333333333333333333333333333333333333333333333333"

const alice: ByteArray =
  #"44444444444444444444444444444444444444444444444444444444"

const bob: ByteArray =
  #"55555555555555555555555555555555555555555555555555555555"

const attacker: ByteArray =
  #"66666666666666666666666666666666666666666666666666666666"

const token_name: ByteArray = "WALLET"

const now: Int = 1_000_000

const min_duration_ms: Int = 1_000

const min_grace_ms: Int = 500

const max_stream_lovelace: Int = 100_000_000

fn wallet_cred() -> Credential {
  Script(wallet_hash)
}

fn own_cred() -> Credential {
  Script(own_hash)
}

fn wallet_output_with(lovelace: Int, own_data: Data) -> Output {
  let datum: Data =
    WalletDatum { spenders: [Pair(own_hash, own_data)], depositors: [] }
  Output {
    address: Address { payment_credential: wallet_cred(), stake_credential: None },
    value: assets.from_lovelace(lovelace)
      |> assets.add(wallet_hash, token_name, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn wallet_output(lovelace: Int) -> Output {
  let zero: Data = 0
  wallet_output_with(lovelace, zero)
}

fn input_of(output: Output, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"9999999999999999999999999999999999999999999999999999999999999999",
      output_index: index,
    },
    output,
  }
}

fn stream_datum(beneficiary: ByteArray, total: Int) -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary),
    locker: own_cred(),
    vesting: [VestedAsset { policy: "", name: "", total }],
    start_time: now,
    end_time: now + min_duration_ms,
    recovery_time: now + min_duration_ms + min_grace_ms,
  }
}

fn stream_output(datum: VestingDatum, lovelace: Int) -> Output {
  let raw: Data = datum
  Output {
    address: Address {
      payment_credential: Script(test_vesting_hash),
      stake_credential: None,
    },
    value: assets.from_lovelace(lovelace),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

fn stream(beneficiary: ByteArray, total: Int) -> Output {
  stream_output(stream_datum(beneficiary, total), total)
}

fn key_output(key: ByteArray, lovelace: Int) -> Output {
  Output {
    address: Address {
      payment_credential: VerificationKey(key),
      stake_credential: None,
    },
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn valid_from(start: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(start), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: Finite(start + 60_000),
      is_inclusive: True,
    },
  }
}

fn spend_tx(outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input_of(wallet_output(100_000_000), 0)],
    outputs: outputs,
    validity_range: valid_from(now),
  }
}

fn run_with(action: PayrollAction, tx: Transaction) -> Bool {
  payroll_only.withdraw(
    wallet_cred(),
    token_name,
    test_vesting_hash,
    min_duration_ms,
    min_grace_ms,
    max_stream_lovelace,
    action,
    own_cred(),
    tx,
  )
}

fn run(tx: Transaction) -> Bool {
  run_with(Run, tx)
}

// ---- Run: payroll streams ----------------------------------------------------

test payroll_run_with_two_streams_is_accepted() {
  run(
    spend_tx(
      [
        wallet_output(70_000_000),
        stream(alice, 20_000_000),
        stream(bob, 10_000_000),
      ],
    ),
  )
}

test unrelated_output_is_allowed_when_wallet_outflow_is_fully_streamed() {
  run(
    spend_tx(
      [
        wallet_output(80_000_000),
        stream(alice, 20_000_000),
        key_output(attacker, 5_000_000),
      ],
    ),
  )
}

test plain_payout_without_stream_is_rejected() fail {
  run(spend_tx([wallet_output(70_000_000), key_output(attacker, 30_000_000)]))
}

test outflow_larger_than_streams_is_rejected() fail {
  run(
    spend_tx(
      [
        wallet_output(60_000_000),
        stream(alice, 20_000_000),
        key_output(attacker, 20_000_000),
      ],
    ),
  )
}

test stream_with_foreign_locker_is_rejected() fail {
  let datum =
    VestingDatum {
      ..stream_datum(alice, 30_000_000),
      locker: VerificationKey(attacker),
    }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test stream_locked_by_the_wallet_is_rejected() fail {
  // A wallet-locked stream could never be recovered: the smart wallet has no
  // withdraw handler to satisfy the vesting `locker` check.
  let datum =
    VestingDatum { ..stream_datum(alice, 30_000_000), locker: wallet_cred() }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test stream_paying_the_treasury_itself_is_rejected() fail {
  let datum =
    VestingDatum {
      ..stream_datum(alice, 30_000_000),
      beneficiary: wallet_cred(),
    }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test backdated_stream_is_rejected() fail {
  let base = stream_datum(alice, 30_000_000)
  let datum =
    VestingDatum {
      ..base,
      start_time: now - 10_000,
      end_time: now - 10_000 + min_duration_ms,
      recovery_time: now - 10_000 + min_duration_ms + min_grace_ms,
    }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test too_short_stream_is_rejected() fail {
  let base = stream_datum(alice, 30_000_000)
  let datum =
    VestingDatum {
      ..base,
      end_time: now + min_duration_ms - 1,
      recovery_time: now + min_duration_ms - 1 + min_grace_ms,
    }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test too_short_grace_is_rejected() fail {
  let base = stream_datum(alice, 30_000_000)
  let datum =
    VestingDatum { ..base, recovery_time: base.end_time + min_grace_ms - 1 }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test stream_above_max_is_rejected() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [input_of(wallet_output(300_000_000), 0)],
      outputs: [
        wallet_output(300_000_000 - max_stream_lovelace - 1),
        stream(alice, max_stream_lovelace + 1),
      ],
      validity_range: valid_from(now),
    }
  run(tx)
}

test underfunded_stream_output_is_rejected() fail {
  run(
    spend_tx(
      [
        wallet_output(80_000_000),
        stream_output(stream_datum(alice, 30_000_000), 20_000_000),
      ],
    ),
  )
}

test native_token_stream_is_rejected() fail {
  let base = stream_datum(alice, 30_000_000)
  let datum =
    VestingDatum {
      ..base,
      vesting: [VestedAsset { policy: attacker, name: "T", total: 1 }],
    }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test datum_hash_stream_is_rejected() fail {
  let out = Output { ..stream(alice, 30_000_000), datum: DatumHash(#"00") }
  run(spend_tx([wallet_output(70_000_000), out]))
}

test rewritten_own_data_is_rejected() fail {
  run(spend_tx([wallet_output_with(70_000_000, 1), stream(alice, 30_000_000)]))
}

test spend_without_any_stream_is_rejected() fail {
  run(spend_tx([wallet_output(100_000_000)]))
}

test unbounded_validity_start_is_rejected() fail {
  let tx =
    Transaction {
      ..spend_tx([wallet_output(70_000_000), stream(alice, 30_000_000)]),
      validity_range: Interval {
        lower_bound: IntervalBound {
          bound_type: NegativeInfinity,
          is_inclusive: True,
        },
        upper_bound: IntervalBound { bound_type: Finite(now), is_inclusive: True },
      },
    }
  run(tx)
}

test treasury_donation_is_rejected() fail {
  let tx =
    Transaction {
      ..spend_tx([wallet_output(70_000_000), stream(alice, 30_000_000)]),
      treasury_donation: Some(1),
    }
  run(tx)
}

// ---- Recover: expired remainders return to the treasury ----------------------

fn recover_tx(stream_input: Output, wallet_after: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input_of(wallet_output(70_000_000), 0), input_of(stream_input, 1)],
    outputs: [wallet_output(wallet_after)],
    validity_range: valid_from(now + 10_000),
  }
}

test recover_into_treasury_is_accepted() {
  run_with(Recover, recover_tx(stream(alice, 30_000_000), 100_000_000))
}

test recover_that_keeps_part_of_the_remainder_is_rejected() fail {
  run_with(Recover, recover_tx(stream(alice, 30_000_000), 90_000_000))
}

test recover_without_a_stream_input_is_rejected() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [input_of(wallet_output(70_000_000), 0)],
      outputs: [wallet_output(70_000_000)],
      validity_range: valid_from(now),
    }
  run_with(Recover, tx)
}

test recover_of_a_foreign_stream_is_rejected() fail {
  let datum =
    VestingDatum {
      ..stream_datum(alice, 30_000_000),
      locker: VerificationKey(attacker),
    }
  run_with(Recover, recover_tx(stream_output(datum, 30_000_000), 100_000_000))
}

test recover_redeemer_cannot_authorize_a_payout() fail {
  // A Spend that drains the wallet while claiming to "recover": the wallet
  // loses value, so the Recover rule rejects it.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        input_of(wallet_output(100_000_000), 0),
        input_of(stream(alice, 30_000_000), 1),
      ],
      outputs: [wallet_output(70_000_000), key_output(attacker, 60_000_000)],
      validity_range: valid_from(now),
    }
  run_with(Recover, tx)
}
