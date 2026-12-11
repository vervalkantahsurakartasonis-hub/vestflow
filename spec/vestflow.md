# VestFlow — linear vesting protocol

## Overview

VestFlow lets a **locker** (a project team, DAO treasury, or employer) lock
ADA and/or native tokens for a **beneficiary** under a linear schedule. The
beneficiary claims the vested portion at any time; unvested value stays
locked under the same terms. After a **recovery time** (strictly after the
schedule ends) the locker may recover whatever remains unclaimed.

The on-chain logic is the IOG **ContractsLibrary** linear-vesting contract
(pre-audit preview, beta): `on-chain/validators/linear_vesting.ak` is a thin
spend-validator wrapper dispatching to the library predicates in
`contracts_library/vesting/linear`. Off-chain transaction building uses the
library's MeshJS builders (`@contracts-library/meshjs`) through
`off-chain/src/vesting.ts`; the frontend (`frontend/`) is a CIP-30 wallet
app against Cardano preprod.

## Actors

- **Locker** — funds a position; may cancel (recover the remainder) strictly
  after `recovery_time`.
- **Beneficiary** — claims vested value. Authorization is by credential:
  a key credential signs, a script credential is invoked (withdraw-0).

## Validator

`linear_vesting` (Plutus V3, unparameterised), script hash
`22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`, preprod address
`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`. The hash
matches the blueprint bundled in `@contracts-library/meshjs`, so the
off-chain builders and this repo's Aiken build target the same script.

Datum (`VestingDatum`, inline):

| Field | Meaning |
|---|---|
| `beneficiary` | Credential allowed to claim |
| `locker` | Credential allowed to cancel after recovery |
| `vesting` | Asset bundle with **original** per-asset totals (ADA = empty policy/name, lovelace) |
| `start_time` | POSIX ms; 0% vested at this instant |
| `end_time` | POSIX ms; 100% vested |
| `recovery_time` | POSIX ms, strictly after `end_time` |

Redeemer: `Claim` or `Cancel`.

## Transactions

- **Lock** — no script runs. An output at the script address carries the
  bundle value and the inline datum. The chain does **not** validate locks,
  so builders must enforce `start_time < end_time < recovery_time`, a
  well-formed bundle (keys strictly ascending, positive totals), and value
  covering the datum totals without unprotected excess
  (`buildVestingDatum` + the library's `lockParts` checks).
- **Claim** — beneficiary-authorized spend. "Now" is the validity range's
  finite lower bound. Vested quantity per asset is floored linear:
  `total * (now - start) / (end - start)`, clamped to `[0, total]`. Before
  `end_time`, a continuation output at the same address with the identical
  datum must keep at least `total - vested` of every asset; the rest goes to
  the beneficiary. At/after `end_time` everything may be taken.
- **Cancel** — locker-authorized spend with validity entirely after
  `recovery_time`; the whole remainder goes to the locker, no continuation.

## Invariants

1. A claim never releases more than the floored vested amount; flooring
   means the schedule never over-releases.
2. Continuation outputs reproduce the datum verbatim, so terms cannot be
   renegotiated by claiming.
3. Only the beneficiary credential can claim; only the locker credential
   can cancel, and only strictly after `recovery_time > end_time`, so a
   locker cannot claw back unvested funds early.
4. A malformed schedule (`start >= end` or `end >= recovery`) can be
   neither claimed nor cancelled — which is why lock-time validation
   off-chain is mandatory, not cosmetic.

## Tests

- On-chain (`linear_vesting.ak`): schedule-math boundaries (0%, floored
  partial, 100%), partial/full claims, over-claim rejection, non-beneficiary
  claim rejection, cancel before/at/after recovery, non-locker cancel
  rejection, malformed-schedule rejection.
- Off-chain (`off-chain/src/vesting.test.ts`): datum construction and
  schedule validation, datum CBOR round-trip, position views at boundaries
  (including after earlier partial claims), position listing/filtering.
