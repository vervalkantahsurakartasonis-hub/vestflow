# VestFlow — linear vesting for teams & DAOs on Cardano

VestFlow is a DeFi dApp for **linear token vesting**: a locker (project team,
DAO treasury, employer) locks ADA and/or native tokens for a beneficiary
under a time schedule; the beneficiary claims the vested portion whenever
they like, and the locker can recover whatever remains after a recovery
time. The frontend shows every position with a live vested / claimable /
locked progress view.

Built for the **Cardano DevX Hackathon** (alwaystrue, sponsored by IOG) with
**cardano-init** and IOG's **ContractsLibrary**: the on-chain validator wraps
the library's linear-vesting predicates in Aiken, and transaction building
uses the library's MeshJS builders.

**Team:** sonis

## Run it

```bash
just frontend   # build everything needed, serve http://localhost:5173
```

The app runs against **Cardano preprod**. Out of the box it reads chain data
through Koios' public preprod API (proxied same-origin by the local server),
so no key is required to browse positions. To use your own provider, copy
[`frontend/.env.example`](frontend/.env.example) to `frontend/.env` and set
`BLOCKFROST_PREPROD_KEY` to a Blockfrost **preprod** project key. Connect a
CIP-30 wallet set to preprod (Eternl, Lace, …) to create positions and
claim/cancel your own; you will need test ADA from the
[Cardano testnet faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).

```bash
just build      # on-chain (Aiken) + off-chain (MeshJS) + frontend bundle
just test       # Aiken checks + off-chain unit tests + devnet integration
```

## How it works

1. **Lock** — the locker creates a position: beneficiary, asset bundle
   (ADA and/or native tokens with original totals), and a schedule
   `start < end < recovery` (POSIX ms). The datum is immutable; the builder
   validates the schedule and bundle before building, because the chain
   does not validate locks and a malformed one could strand funds.
2. **Claim** — the beneficiary withdraws the linearly vested portion
   (floored, so it never over-releases). Before the end time the unvested
   remainder stays locked at the script under the identical datum.
3. **Cancel** — strictly after the recovery time, the locker recovers
   whatever remains unclaimed.

Protocol details and invariants: [`spec/vestflow.md`](spec/vestflow.md).

## Deployed scripts (preprod)

The vesting validator is unparameterised, so its address is fixed. It is
live on preprod (positions at the address are visible in the app) and its
hash matches both this repo's Aiken build (`blueprint/plutus.json`) and the
blueprint bundled in `@contracts-library/meshjs`:

| Item | Value |
|---|---|
| Linear vesting validator (Plutus V3) script hash | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` |
| Linear vesting script address (preprod) | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |
| Policy IDs | None minted by VestFlow itself — positions can vest any existing native token; the bundle in each datum names its policy IDs |

Own-wallet preprod proof (12 Dec 2026, lock 5 tADA over a 10-minute window,
claim mid-vesting, cancel after recovery):

| Step | Transaction |
|---|---|
| Lock | [`5c85b827e3f5a483451506576e55ccc02efa46f97f5ef73ee0024a6627578208`](https://preprod.cexplorer.io/tx/5c85b827e3f5a483451506576e55ccc02efa46f97f5ef73ee0024a6627578208) |
| Claim | [`dfceaec7466f3f76020f7e7e3905d2a1434398231cd6e55e873eab391beba43a`](https://preprod.cexplorer.io/tx/dfceaec7466f3f76020f7e7e3905d2a1434398231cd6e55e873eab391beba43a) |
| Cancel | [`f74b28b756cecb66f4524a24580f557fe3a62cb3de2ab6db7bdd781b0a80d542`](https://preprod.cexplorer.io/tx/f74b28b756cecb66f4524a24580f557fe3a62cb3de2ab6db7bdd781b0a80d542) |

The scaffold's gift-card example is retained alongside VestFlow (see below);
its validators are parameterised per gift card / Settings instance, so they
have no single fixed address. Their unparameterised compiled hashes in
`blueprint/plutus.json` are `876dbae38b2798316a0e0286c927477721d3cf0d8d035069a1964779`
(`gift_card` mint) and `f214370adac93600cf279fb5894a404ef5ee9cd07ffb6166b5bcd103`
(`redeem` spend).

## Architecture

```
vestflow/
├── on-chain/     # Aiken: linear_vesting validator (ContractsLibrary predicates)
│                 #        + gift-card example gated by Settings
├── off-chain/    # MeshJS library: VestFlow lock/claim/cancel + position indexer
│                 #        (src/vesting.ts), gift-card + Settings bindings
├── frontend/     # Web app (CIP-30 wallet, preprod) — `just frontend`
├── devnet/       # Yaci DevKit local devnet + integration smoke test
├── blueprint/    # CIP-57 blueprint produced by the on-chain build
├── spec/         # Protocol specifications (vestflow.md, giftcard.md)
└── Justfile      # just build / just test / just frontend / just clean
```

Components compose through the blueprint (`blueprint/plutus.json`, written
by the on-chain build) and the shared `.env` connection seam
(`CARDANO_NETWORK=preprod`).

## Tests

- **On-chain** (`just test-on-chain`, Aiken): VestFlow's own tests cover
  schedule-math boundaries (0%, floored partial, 100%), partial and full
  claims, over-claim rejection, non-beneficiary claims, cancel
  before/at/after recovery, non-locker cancels, and malformed schedules —
  alongside the gift-card example's tests.
- **Off-chain** (`just test-off-chain`, vitest): datum construction and
  schedule validation, datum CBOR round-trip, position views at schedule
  boundaries (including after earlier partial claims), and position
  listing/filtering — plus the scaffold's gift-card/Settings tests.
- **Devnet** (`just test-integration`): Yaci DevKit integration smoke test
  (skips cleanly when yaci-devkit is not installed).

## Third-party components

- [cardano-init](https://github.com/input-output-hk/cardano-init) — project
  scaffold (first commit), including the gift-card worked example and the
  Settings pause gate.
- [ContractsLibrary](https://github.com/input-output-hk/contracts-library)
  (IOG, beta/pre-audit) — linear-vesting predicates
  (`contracts-library-aiken`) and MeshJS transaction builders
  (`@contracts-library/meshjs`). VestFlow's own code is the validator
  wrapper + tests, the off-chain `VestFlow` bindings/indexer/views, and the
  frontend.
- [MeshJS](https://meshjs.dev) (`@meshsdk/core`) — transaction building,
  providers (Blockfrost/Koios), CIP-30 wallet.
- [Aiken](https://aiken-lang.org), [Yaci DevKit](https://devkit.yaci.xyz).

The ContractsLibrary contracts are pre-audit previews; VestFlow is a
hackathon build on preprod, not mainnet-ready software.
