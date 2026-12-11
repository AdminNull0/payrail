//// Payrail `payroll_only`: a delegated withdraw-0 spender script for a
//// contracts-library smart wallet. Stateless (`Data = 0`). Built on the
//// library's withdrawal framework (`reference_publish` / `reference_withdraw`),
//// following the same shape as the library's reference `fee_cap` validator.
//// The rules live in `payroll_logic`.

use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite, Interval, IntervalBound, NegativeInfinity}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/smart_wallet/types.{WalletDatum}
use contracts_library/smart_wallet/withdrawal
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting
use payroll_logic.{PayrollPolicy, only_payroll_streams, policy_valid}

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

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    let policy =
      PayrollPolicy { vesting_hash, min_duration, min_grace, max_stream }
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Spender,
      fn(t) { only_payroll_streams(t, wallet, wallet_token_name, policy) },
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

fn wallet_input(lovelace: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"9999999999999999999999999999999999999999999999999999999999999999",
      output_index: 0,
    },
    output: wallet_output(lovelace),
  }
}

fn stream_datum(beneficiary: ByteArray, total: Int) -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary),
    locker: wallet_cred(),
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
    inputs: [wallet_input(100_000_000)],
    outputs: outputs,
    validity_range: valid_from(now),
  }
}

fn run(tx: Transaction) -> Bool {
  payroll_only.withdraw(
    wallet_cred(),
    token_name,
    test_vesting_hash,
    min_duration_ms,
    min_grace_ms,
    max_stream_lovelace,
    "",
    Script(own_hash),
    tx,
  )
}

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

test payer_change_output_is_allowed_when_wallet_funds_only_streams() {
  run(
    spend_tx(
      [
        wallet_output(80_000_000),
        stream(alice, 20_000_000),
        key_output(attacker, 5_000_000),
      ],
    ),
  )
    |> fn(ok) { ok }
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
    VestingDatum { ..stream_datum(alice, 30_000_000), locker: VerificationKey(attacker) }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test stream_paying_the_treasury_itself_is_rejected() fail {
  let datum =
    VestingDatum { ..stream_datum(alice, 30_000_000), beneficiary: wallet_cred() }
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
  let datum = VestingDatum { ..base, recovery_time: base.end_time + min_grace_ms - 1 }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test stream_above_max_is_rejected() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_input(300_000_000)],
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
    VestingDatum { ..base, vesting: [VestedAsset { policy: attacker, name: "T", total: 1 }] }
  run(spend_tx([wallet_output(70_000_000), stream_output(datum, 30_000_000)]))
}

test datum_hash_stream_is_rejected() fail {
  let out =
    Output { ..stream(alice, 30_000_000), datum: transaction.DatumHash(#"00") }
  run(spend_tx([wallet_output(70_000_000), out]))
}

test rewritten_own_data_is_rejected() fail {
  run(
    spend_tx([wallet_output_with(70_000_000, 1), stream(alice, 30_000_000)]),
  )
}

test spend_without_any_stream_is_rejected() fail {
  run(spend_tx([wallet_output(100_000_000)]))
}

test unbounded_validity_start_is_rejected() fail {
  let tx =
    Transaction {
      ..spend_tx([wallet_output(70_000_000), stream(alice, 30_000_000)]),
      validity_range: Interval {
        lower_bound: IntervalBound { bound_type: NegativeInfinity, is_inclusive: True },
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
