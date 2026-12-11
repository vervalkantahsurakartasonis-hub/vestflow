import {
  type BuiltTx,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type NetworkInput,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  cancelParts,
  claimParts,
  type Credential,
  lockParts,
  sortVestingBundle,
  type VestedAsset,
  type VestingDatum,
  vestedQuantity,
  vestingScriptAddress,
} from "@contracts-library/meshjs";

import type { GiftCardProvider } from "./contract.js";

// VestFlow off-chain bindings for the ContractsLibrary linear-vesting
// validator (on-chain wrapper: on-chain/validators/linear_vesting.ak, whose
// compiled hash matches the blueprint bundled in @contracts-library/meshjs).
// Framework-agnostic and browser-safe: a frontend supplies its own CIP-30
// wallet + provider, a backend supplies a MeshWallet.
//
// Lifecycle: lock (locker funds a position for a beneficiary) -> claim
// (beneficiary withdraws the linearly vested portion, remainder stays locked
// under the same datum) -> cancel (locker recovers the remainder strictly
// after recoveryTime).

export type { Credential, VestedAsset, VestingDatum };

/** Script hash of the linear-vesting validator (Plutus V3). */
export const VESTING_SCRIPT_HASH =
  "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1";

/** Bech32 script address for a network id (0 = testnets incl. preprod). */
export function vestingAddress(networkId: 0 | 1 = 0): string {
  return vestingScriptAddress(networkId);
}

/**
 * Payment credential of a bech32 address, in the form the datum carries.
 * Key addresses authorize by signing; script addresses by invocation.
 */
export function credentialFromAddress(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  if (scriptHash) return { kind: "script", hash: scriptHash };
  throw new Error(`Address has no payment credential: ${address}`);
}

export type CreateVestingParams = {
  /** Bech32 address that may claim. */
  beneficiaryAddress: string;
  /** Bech32 address that may recover after recoveryTime (usually the payer). */
  lockerAddress: string;
  /**
   * Assets to vest, with their original totals. ADA is the entry with empty
   * policyId/assetName and total in lovelace. Sorted into the validator's
   * required order for you; duplicates are rejected by the builder.
   */
  assets: VestedAsset[];
  /** POSIX ms when claiming starts (0% vested at this instant). */
  startTime: number;
  /** POSIX ms when 100% is vested. Must be after startTime. */
  endTime: number;
  /** POSIX ms after which the locker may cancel. Must be after endTime. */
  recoveryTime: number;
};

/**
 * Build (and validate) the datum for a new position. The chain does not
 * validate a lock, so a malformed schedule could strand funds: reject
 * anything but startTime < endTime < recoveryTime here, before any tx exists.
 */
export function buildVestingDatum(params: CreateVestingParams): VestingDatum {
  const { startTime, endTime, recoveryTime } = params;
  if (!(startTime < endTime && endTime < recoveryTime)) {
    throw new Error(
      "Invalid vesting schedule: require startTime < endTime < recoveryTime",
    );
  }
  if (params.assets.length === 0) {
    throw new Error("Invalid vesting bundle: at least one asset is required");
  }
  for (const asset of params.assets) {
    if (asset.total <= 0n) {
      throw new Error("Invalid vesting bundle: every total must be positive");
    }
  }
  return {
    beneficiary: credentialFromAddress(params.beneficiaryAddress),
    locker: credentialFromAddress(params.lockerAddress),
    vesting: sortVestingBundle(params.assets),
    startTime,
    endTime,
    recoveryTime,
  };
}

// --- Datum decoding (position indexer) --------------------------------------

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
  bytes?: string;
  int?: number | bigint;
};

function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint"
    ? Number(index)
    : null;
}

function decodeCredential(value: PlutusJson | undefined): Credential {
  const index = constrIndex(value);
  const hash = value?.fields?.[0]?.bytes;
  if ((index !== 0 && index !== 1) || typeof hash !== "string") {
    throw new Error("Not a vesting credential");
  }
  return { kind: index === 0 ? "key" : "script", hash };
}

/**
 * Decode an inline datum (CBOR hex, as indexers return it in
 * `utxo.output.plutusData`) back into a VestingDatum. Throws on anything
 * that is not a well-formed vesting datum, so callers listing the script
 * address can skip foreign/malformed UTxOs.
 */
export function decodeVestingDatum(datumCbor: string): VestingDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const fields = json.fields;
  if (constrIndex(json) !== 0 || !fields || fields.length !== 6) {
    throw new Error("Not a VestingDatum");
  }
  const [beneficiary, locker, vesting, startTime, endTime, recoveryTime] =
    fields;
  const assets = vesting?.list;
  if (!assets) throw new Error("Not a VestingDatum: missing asset list");
  return {
    beneficiary: decodeCredential(beneficiary),
    locker: decodeCredential(locker),
    vesting: assets.map((entry) => {
      const parts = entry.fields;
      if (constrIndex(entry) !== 0 || !parts || parts.length !== 3) {
        throw new Error("Not a VestedAsset");
      }
      const [policy, name, total] = parts;
      if (
        typeof policy?.bytes !== "string" ||
        typeof name?.bytes !== "string" ||
        total?.int === undefined
      ) {
        throw new Error("Not a VestedAsset");
      }
      return {
        policyId: policy.bytes,
        assetName: name.bytes,
        total: BigInt(total.int),
      };
    }),
    startTime: Number(startTime?.int),
    endTime: Number(endTime?.int),
    recoveryTime: Number(recoveryTime?.int),
  };
}

// --- Position views -----------------------------------------------------------

/** A vesting position found at the script address. */
export type VestingPosition = {
  utxo: UTxO;
  datum: VestingDatum;
};

export type AssetView = {
  policyId: string;
  assetName: string;
  /** Original total from the datum. */
  total: bigint;
  /** Currently locked in the UTxO. */
  locked: bigint;
  /** Vested by `now` under the schedule (floored linear formula). */
  vested: bigint;
  /** Claimable right now: vested minus what earlier claims already took. */
  claimable: bigint;
  /** Must remain locked after a claim at `now`. */
  remainder: bigint;
};

export type PositionView = {
  /** 0..1 fraction of the schedule elapsed (time-based). */
  progress: number;
  assets: AssetView[];
  /** True once `now` is strictly past recoveryTime (locker may cancel). */
  cancellable: boolean;
};

/**
 * What a position looks like at `now` (POSIX ms): per-asset vested /
 * claimable / remainder, using the same floored formula as the validator.
 * `locked` comes from the UTxO value, so claimable accounts for partial
 * claims already made.
 */
export function positionView(position: VestingPosition, now: number): PositionView {
  const { datum, utxo } = position;
  const lockedByUnit = new Map<string, bigint>();
  for (const asset of utxo.output.amount) {
    lockedByUnit.set(asset.unit, BigInt(asset.quantity));
  }
  const assets = datum.vesting.map((entry) => {
    const unit =
      entry.policyId === "" ? "lovelace" : entry.policyId + entry.assetName;
    const locked = lockedByUnit.get(unit) ?? 0n;
    const vested = vestedQuantity(
      entry.total,
      datum.startTime,
      datum.endTime,
      now,
    );
    const remainder = entry.total - vested;
    const claimable = locked > remainder ? locked - remainder : 0n;
    return {
      policyId: entry.policyId,
      assetName: entry.assetName,
      total: entry.total,
      locked,
      vested,
      claimable,
      remainder,
    };
  });
  const span = datum.endTime - datum.startTime;
  const progress =
    span <= 0 ? 1 : Math.min(1, Math.max(0, (now - datum.startTime) / span));
  return { progress, assets, cancellable: now > datum.recoveryTime };
}

/**
 * List vesting positions at the script address via any Mesh fetcher
 * (Blockfrost/Koios-backed provider, Yaci devnet, ...). UTxOs whose datum
 * does not decode as a VestingDatum are skipped. Optionally keep only
 * positions where `credential` is beneficiary or locker.
 */
export async function listPositions(
  fetcher: IFetcher,
  options: { networkId?: 0 | 1; credential?: Credential } = {},
): Promise<VestingPosition[]> {
  const utxos = await fetcher.fetchAddressUTxOs(
    vestingAddress(options.networkId ?? 0),
  );
  const positions: VestingPosition[] = [];
  for (const utxo of utxos) {
    const datumCbor = utxo.output.plutusData;
    if (!datumCbor) continue;
    let datum: VestingDatum;
    try {
      datum = decodeVestingDatum(datumCbor);
    } catch {
      continue; // foreign or malformed datum at the script address
    }
    if (options.credential) {
      const { kind, hash } = options.credential;
      const involved = [datum.beneficiary, datum.locker].some(
        (c) => c.kind === kind && c.hash === hash,
      );
      if (!involved) continue;
    }
    positions.push({ utxo, datum });
  }
  return positions;
}

// --- Transaction building -----------------------------------------------------

export type VestFlowInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  /** 0 for testnets (preprod/preview/devnet), 1 for mainnet. */
  networkId?: 0 | 1;
};

export class VestFlow {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly networkId: 0 | 1;
  private readonly builder: TxBuilder;

  constructor(input: VestFlowInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.networkId = input.networkId ?? 0;
    this.builder = new TxBuilder({
      network: input.network,
      provider: input.provider,
    });
  }

  /** The script address positions are locked at on this network. */
  get scriptAddress(): string {
    return vestingAddress(this.networkId);
  }

  /** All positions at the script address, optionally filtered by credential. */
  listPositions(credential?: Credential): Promise<VestingPosition[]> {
    return listPositions(this.provider, {
      networkId: this.networkId,
      credential,
    });
  }

  /**
   * Build the lock transaction creating a position. Returns the UNSIGNED
   * built tx: `await built.sign()` then `await built.submit()`.
   */
  lock = async (params: CreateVestingParams): Promise<BuiltTx> => {
    const datum = buildVestingDatum(params);
    return this.builder.build(
      lockParts({ datum, networkId: this.networkId }),
      { payer: this.wallet },
    );
  };

  /**
   * Build a claim transaction for `position` as of `validFrom` (POSIX ms,
   * default now). The beneficiary credential must sign (the wallet is
   * expected to be the beneficiary's); the unvested remainder returns to the
   * script under the same datum.
   */
  claim = async (
    position: VestingPosition,
    validFrom: number = Date.now(),
  ): Promise<BuiltTx> => {
    return this.builder.build(
      claimParts({
        vestingUtxo: position.utxo,
        datum: position.datum,
        validFrom,
      }),
      { payer: this.wallet },
    );
  };

  /**
   * Build a cancel transaction recovering the remainder to the locker.
   * Only valid strictly after recoveryTime; the locker must sign.
   */
  cancel = async (
    position: VestingPosition,
    validFrom: number = Date.now(),
  ): Promise<BuiltTx> => {
    if (validFrom <= position.datum.recoveryTime) {
      throw new Error(
        "Cannot cancel yet: recoveryTime has not passed " +
          `(${new Date(position.datum.recoveryTime).toISOString()})`,
      );
    }
    return this.builder.build(
      cancelParts({
        vestingUtxo: position.utxo,
        datum: position.datum,
        validFrom,
      }),
      { payer: this.wallet },
    );
  };
}
