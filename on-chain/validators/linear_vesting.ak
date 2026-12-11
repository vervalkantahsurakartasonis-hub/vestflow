//// VestFlow — linear vesting spend validator.
////
//// Thin wrapper over the ContractsLibrary linear-vesting predicates
//// (`contracts_library/vesting/linear`): the datum carries the beneficiary
//// and locker credentials, the locked asset bundle with per-asset totals,
//// and the schedule (`start_time < end_time < recovery_time`, POSIX ms).
////
//// - `Claim`: the beneficiary withdraws up to the linearly vested portion;
////   before `end_time` a continuation output at this same address must keep
////   the unvested remainder under the identical datum.
//// - `Cancel`: strictly after `recovery_time` the locker recovers whatever
////   remains.
////
//// The validation logic itself is the library's (pre-audit preview); this
//// module only dispatches on the redeemer, plus VestFlow's own tests below.

use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/vesting/linear
use contracts_library/vesting/types.{
  Cancel, Claim, VestedAsset, VestingDatum, VestingRedeemer,
}

validator linear_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        linear.validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> linear.validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// VestFlow's own tests: schedule math boundaries and the claim/cancel rules
// exercised through the validator entry point above.

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const stranger_key =
  #"77777777777777777777777777777777777777777777777777777777"

// 100 lovelace vesting linearly over [1000, 2000], recovery at 3000.
fn test_datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [VestedAsset { policy: "", name: "", total: 100 }],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn vesting_input(d: VestingDatum, lovelace: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    output: Output {
      address: from_script(own_script),
      value: assets.from_lovelace(lovelace),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn continuation(d: VestingDatum, lovelace: Int) -> Output {
  Output {
    address: from_script(own_script),
    value: assets.from_lovelace(lovelace),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn spend_tx(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

fn run_spend(
  d: VestingDatum,
  redeemer: VestingRedeemer,
  tx: Transaction,
) -> Bool {
  linear_vesting.spend(
    Some(d),
    redeemer,
    OutputReference {
      transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    tx,
  )
}

// Schedule math: 0% at/before start, floored partial, 100% at/after end.
test vested_quantity_boundaries() {
  linear.vested_quantity(100, 1000, 2000, 999) == 0 && linear.vested_quantity(
    100,
    1000,
    2000,
    1000,
  ) == 0 && linear.vested_quantity(100, 1000, 2000, 1500) == 50 && linear.vested_quantity(
    100,
    1000,
    2000,
    1999,
  ) == 99 && linear.vested_quantity(100, 1000, 2000, 2000) == 100 && linear.vested_quantity(
    100,
    1000,
    2000,
    5000,
  ) == 100
}

// Flooring never over-releases: 10 over [0, 3] releases 3, then 6, then 10.
test vested_quantity_floors() {
  linear.vested_quantity(10, 0, 3, 1) == 3 && linear.vested_quantity(
    10,
    0,
    3,
    2,
  ) == 6 && linear.vested_quantity(10, 0, 3, 3) == 10
}

test partial_claim_keeps_remainder() {
  let d = test_datum()
  // At 1500 half has vested: claim 50, continuation keeps 50.
  let tx =
    spend_tx(
      1500,
      [vesting_input(d, 100)],
      [continuation(d, 50)],
      [beneficiary_key],
    )
  run_spend(d, Claim, tx)
}

test fail_claim_more_than_vested() fail {
  let d = test_datum()
  // At 1500 only 50 has vested; keeping just 49 would over-release.
  let tx =
    spend_tx(
      1500,
      [vesting_input(d, 100)],
      [continuation(d, 49)],
      [beneficiary_key],
    )
  run_spend(d, Claim, tx)
}

test fail_claim_before_start_without_full_continuation() fail {
  let d = test_datum()
  // Nothing vested at 1000, so the whole 100 must stay locked.
  let tx =
    spend_tx(
      1000,
      [vesting_input(d, 100)],
      [continuation(d, 99)],
      [beneficiary_key],
    )
  run_spend(d, Claim, tx)
}

test full_claim_at_end_takes_everything() {
  let d = test_datum()
  let tx = spend_tx(2000, [vesting_input(d, 100)], [], [beneficiary_key])
  run_spend(d, Claim, tx)
}

test fail_claim_by_non_beneficiary() fail {
  let d = test_datum()
  let tx = spend_tx(2000, [vesting_input(d, 100)], [], [stranger_key])
  run_spend(d, Claim, tx)
}

test fail_claim_with_malformed_schedule() fail {
  let d = VestingDatum { ..test_datum(), start_time: 2000, end_time: 1000 }
  let tx = spend_tx(3000, [vesting_input(d, 100)], [], [beneficiary_key])
  run_spend(d, Claim, tx)
}

test cancel_after_recovery_by_locker() {
  let d = test_datum()
  let tx = spend_tx(3001, [vesting_input(d, 100)], [], [locker_key])
  run_spend(d, Cancel, tx)
}

test fail_cancel_at_recovery_time() fail {
  let d = test_datum()
  // Recovery must be strictly past: validity lower bound 3000 is not enough.
  let tx = spend_tx(3000, [vesting_input(d, 100)], [], [locker_key])
  run_spend(d, Cancel, tx)
}

test fail_cancel_before_recovery() fail {
  let d = test_datum()
  let tx = spend_tx(2500, [vesting_input(d, 100)], [], [locker_key])
  run_spend(d, Cancel, tx)
}

test fail_cancel_by_non_locker() fail {
  let d = test_datum()
  let tx = spend_tx(3001, [vesting_input(d, 100)], [], [beneficiary_key])
  run_spend(d, Cancel, tx)
}
