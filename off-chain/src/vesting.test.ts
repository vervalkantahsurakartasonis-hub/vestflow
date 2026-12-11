import { serializeData, type UTxO } from "@meshsdk/core";
import { vestingDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  buildVestingDatum,
  credentialFromAddress,
  decodeVestingDatum,
  listPositions,
  positionView,
  vestingAddress,
  type VestingDatum,
  type VestingPosition,
} from "./vesting.js";

// Well-known throwaway testnet address (BIP39 "abandon ... about" wallet).
const TEST_ADDRESS =
  "addr_test1qq8ac7qqy0vtulyl7wntmsxc6wex80gvcyjy33qffrhm7sh927ysx5sftuw0dlft05dz3c7revpf7jx0xnlcjz3g69mqkt5dmn";
const TEST_PUBKEY_HASH =
  "0fdc780023d8be7c9ff3a6bdc0d8d3b263bd0cc12448c40948efbf42";

const DATUM: VestingDatum = {
  beneficiary: { kind: "key", hash: "11".repeat(28) },
  locker: { kind: "key", hash: "44".repeat(28) },
  vesting: [
    { policyId: "", assetName: "", total: 10_000_000n },
    { policyId: "33".repeat(28), assetName: "544f4b454e", total: 1_000n },
  ],
  startTime: 1_000,
  endTime: 2_000,
  recoveryTime: 3_000,
};

function positionWith(lovelace: bigint, token: bigint): VestingPosition {
  const utxo = {
    input: { txHash: "00".repeat(32), outputIndex: 0 },
    output: {
      address: vestingAddress(0),
      amount: [
        { unit: "lovelace", quantity: lovelace.toString() },
        {
          unit: "33".repeat(28) + "544f4b454e",
          quantity: token.toString(),
        },
      ],
    },
  } as unknown as UTxO;
  return { utxo, datum: DATUM };
}

describe("VestFlow off-chain", () => {
  it("derives the preprod script address", () => {
    expect(vestingAddress(0)).toBe(
      "addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq",
    );
  });

  it("extracts a key credential from a wallet address", () => {
    expect(credentialFromAddress(TEST_ADDRESS)).toEqual({
      kind: "key",
      hash: TEST_PUBKEY_HASH,
    });
  });

  it("extracts a script credential from the script address", () => {
    expect(credentialFromAddress(vestingAddress(0))).toEqual({
      kind: "script",
      hash: "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1",
    });
  });

  it("builds a datum and sorts the bundle ada-first", () => {
    const datum = buildVestingDatum({
      beneficiaryAddress: TEST_ADDRESS,
      lockerAddress: TEST_ADDRESS,
      assets: [
        { policyId: "33".repeat(28), assetName: "544f4b454e", total: 5n },
        { policyId: "", assetName: "", total: 10_000_000n },
      ],
      startTime: 1_000,
      endTime: 2_000,
      recoveryTime: 3_000,
    });
    expect(datum.vesting[0]?.policyId).toBe("");
    expect(datum.beneficiary).toEqual({ kind: "key", hash: TEST_PUBKEY_HASH });
  });

  it("rejects malformed schedules before any tx exists", () => {
    const base = {
      beneficiaryAddress: TEST_ADDRESS,
      lockerAddress: TEST_ADDRESS,
      assets: [{ policyId: "", assetName: "", total: 10_000_000n }],
      startTime: 1_000,
      endTime: 2_000,
      recoveryTime: 3_000,
    };
    expect(() => buildVestingDatum({ ...base, endTime: 1_000 })).toThrow(
      /startTime < endTime < recoveryTime/,
    );
    expect(() => buildVestingDatum({ ...base, recoveryTime: 2_000 })).toThrow(
      /startTime < endTime < recoveryTime/,
    );
    expect(() => buildVestingDatum({ ...base, assets: [] })).toThrow(
      /at least one asset/,
    );
  });

  it("round-trips the datum through CBOR", () => {
    const cbor = serializeData(vestingDatumToData(DATUM));
    expect(decodeVestingDatum(cbor)).toEqual(DATUM);
  });

  it("rejects foreign datums", () => {
    expect(() => decodeVestingDatum("d8799f0102ff")).toThrow(/VestingDatum/);
  });

  it("computes vested/claimable/remainder at schedule boundaries", () => {
    const full = positionWith(10_000_000n, 1_000n);

    const atStart = positionView(full, 1_000);
    expect(atStart.progress).toBe(0);
    expect(atStart.assets[0]).toMatchObject({
      vested: 0n,
      claimable: 0n,
      remainder: 10_000_000n,
    });
    expect(atStart.cancellable).toBe(false);

    const halfway = positionView(full, 1_500);
    expect(halfway.progress).toBe(0.5);
    expect(halfway.assets[0]).toMatchObject({
      vested: 5_000_000n,
      claimable: 5_000_000n,
      remainder: 5_000_000n,
    });
    expect(halfway.assets[1]).toMatchObject({
      vested: 500n,
      claimable: 500n,
      remainder: 500n,
    });

    const atEnd = positionView(full, 2_000);
    expect(atEnd.progress).toBe(1);
    expect(atEnd.assets[0]).toMatchObject({
      vested: 10_000_000n,
      claimable: 10_000_000n,
      remainder: 0n,
    });

    expect(positionView(full, 3_000).cancellable).toBe(false);
    expect(positionView(full, 3_001).cancellable).toBe(true);
  });

  it("claimable accounts for earlier partial claims", () => {
    // Half already claimed: 5 ADA + 500 TOKEN remain locked at t=1500,
    // so nothing more is claimable until the schedule advances.
    const afterClaim = positionWith(5_000_000n, 500n);
    const view = positionView(afterClaim, 1_500);
    expect(view.assets[0]?.claimable).toBe(0n);
    expect(view.assets[1]?.claimable).toBe(0n);
    // By t=1750 another quarter has vested.
    const later = positionView(afterClaim, 1_750);
    expect(later.assets[0]?.claimable).toBe(2_500_000n);
  });

  it("lists positions from a fetcher, skipping foreign datums", async () => {
    const good = positionWith(10_000_000n, 1_000n);
    good.utxo.output.plutusData = serializeData(vestingDatumToData(DATUM));
    const foreign = positionWith(2_000_000n, 0n);
    foreign.utxo.output.plutusData = "d8799f0102ff";
    const fetcher = {
      fetchAddressUTxOs: async (address: string) => {
        expect(address).toBe(vestingAddress(0));
        return [good.utxo, foreign.utxo];
      },
    };
    const positions = await listPositions(fetcher as never);
    expect(positions).toHaveLength(1);
    expect(positions[0]?.datum).toEqual(DATUM);

    const mine = await listPositions(fetcher as never, {
      credential: { kind: "key", hash: "11".repeat(28) },
    });
    expect(mine).toHaveLength(1);
    const notMine = await listPositions(fetcher as never, {
      credential: { kind: "key", hash: "77".repeat(28) },
    });
    expect(notMine).toHaveLength(0);
  });
});
