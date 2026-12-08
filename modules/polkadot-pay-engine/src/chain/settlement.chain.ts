// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { Enum, InvalidTxError, createClient } from "polkadot-api";
import type { PolkadotClient } from "polkadot-api";
import { getWsProvider } from "polkadot-api/ws";
import { sr25519CreateDerive } from "@polkadot-labs/hdkd";
import { entropyToMiniSecret, mnemonicToEntropy, sr25519, ss58Address } from "@polkadot-labs/hdkd-helpers";
import { bytesToNumberLE, numberToBytesLE } from "@noble/curves/utils.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { concat, of, type Subscription } from "rxjs";

import { componentLogger, SILENT_LOGGER } from "../logger.js";
import type { EngineLogger } from "../types.js";
import { buildGeneralTransaction, type GeneralTxContext } from "./general-tx.js";
import { blake2_256 } from "./scale.js";
import { deriveSettlementAddress } from "./settlement.mnemonic.js";
import { exactDenominationPlanks } from "./settlement.value.js";

// CustomInvalidity in paritytech/individuality-community/pallets/coinage/src/lib.rs.
const COINAGE_INVALIDITY: Partial<Record<number, string>> = {
  35: "NoCoin",
  36: "CoinTooOld",
  37: "SplitIntoNotSorted",
  38: "SplitExponentTooSmall",
  39: "InternalError",
  40: "SplitTooBig",
  41: "InvalidSplit",
  42: "EmptySplit",
  43: "TooManySplits",
  45: "MemberKeyAlreadyUsed",
  46: "RecyclerAlreadyUnloaded",
  47: "DenominationTooBig",
  48: "DenominationTooSmall",
  49: "DenominationOutOfBound",
  50: "NoUnloadingRecycler",
  51: "InvalidMemberKey",
  52: "InvalidCall",
  53: "AddressAlreadyHasCoin",
  54: "OriginToAsCoinMustBeSigned",
  55: "InvalidUnloadTokenProof",
  56: "InvalidUnloadTokenPeriod",
  57: "UnloadTokenAlreadyConsumed",
  58: "UnloadTokenCounterOutOfRange",
  59: "InvalidRecyclerRevision",
  60: "NoRecycler",
  61: "TransactionNotLocal",
  62: "NothingToBuild",
  63: "SplitExponentTooBig",
  64: "InvalidUnloadTokenPeriodOrRingIndex",
  65: "DuplicateDestinationsInSplit",
  66: "CoinAmountBelowFee",
  67: "InvalidProofOfOwnership",
  68: "FeeCoinBelowMinimum",
  69: "FromOutputFeeNotAllowed",
  70: "EmptyAliasProofs",
  71: "InvalidPaidTokenRingRevision",
  73: "CannotConvertAssetToNative",
  74: "CoinTemporarilyLocked",
  75: "InvalidAliasProof",
  76: "MaxFeeInsufficientForUnload",
  77: "MaxFeeNotAllowedForPrepaid",
  78: "LossyDenominationConversion",
  79: "FirstCallAliasMismatch",
  80: "InfallibleUnpaidSignedOriginMustBeSigned",
  81: "InfallibleUnpaidSignedInsufficientBalance",
  83: "EmptyMixedOutput",
  84: "EmptyUnpaidLoadBatch",
  85: "InstanceNotFound",
  86: "AliasTemporarilyLocked",
  87: "PotCannotCoverLoadDeposit",
  88: "LoadDepositOldTierOccupied",
  89: "EmptyInputs",
  90: "UnloadedValueBelowFee",
};

function describeCoinageInvalidity(err: unknown): string | undefined {
  if (!(err instanceof InvalidTxError)) return;
  const validity = err.error;
  if (validity?.type !== "Invalid" || validity.value?.type !== "Custom") return;
  const code = validity.value.value;
  if (typeof code !== "number") return;
  return `coin transfer rejected: ${COINAGE_INVALIDITY[code] ?? "Invalid / Custom"} (${code})`;
}

const toHex = (bytes: Uint8Array): string => "0x" + bytesToHex(bytes);

async function encodedCallBytes(tx: {
  getEncodedData: () => Promise<{ asBytes?: () => Uint8Array } | Uint8Array>;
}): Promise<Uint8Array> {
  const data = await tx.getEncodedData();
  if (data instanceof Uint8Array) return data;
  if (typeof data.asBytes === "function") return data.asBytes();
  throw new Error("unexpected encoded call shape");
}

/** Explicit values of the origin extensions: the coin itself is the origin (`AsCoinage::AsCoin`). */
const COINAGE_ORIGIN_EXTENSIONS = {
  AsPerson: undefined,
  AsProofOfInkParticipant: undefined,
  ScoreAsParticipant: undefined,
  GameAsInvited: undefined,
  PeopleLiteAuth: undefined,
  AsMember: undefined,
  AsCoinage: Enum("AsCoin"),
  AsResources: undefined,
  HonourAuth: undefined,
  AuthorizeCall: undefined,
  RestrictOrigins: true,
};

/**
 * A payment coin arrives as a 64-byte schnorrkel "canonical" sr25519 secret
 * (32-byte canonical scalar ‖ 32-byte nonce). schnorrkel stores the scalar in
 * canonical (÷8 cofactor) form, but the hdkd-helpers sr25519 backend — the same
 * one the payer's host and the Coinage pallet use — expects the ed25519 (×8)
 * scalar form. Recover it exactly as the host signer does (product-sdk
 * terminal/host-signer.ts) so our derived public key and signatures match the
 * account the chain recorded in Coinage.CoinsByOwner.
 */
function coinSecretToEd25519Bytes(coinSecret: Uint8Array): Uint8Array {
  const scalar = numberToBytesLE(bytesToNumberLE(coinSecret.subarray(0, 32)) << 3n, 32);
  const ed = new Uint8Array(64);
  ed.set(scalar, 0);
  ed.set(coinSecret.subarray(32, 64), 32);
  return ed;
}

/** Hook failures are diagnostics, never a reason to fail or retry a transfer that already landed. */
async function runHook<A extends unknown[]>(
  log: EngineLogger,
  name: string,
  hook: ((...args: A) => void | Promise<void>) | undefined,
  ...args: A
): Promise<void> {
  if (!hook) return;
  try {
    await hook(...args);
  } catch (err) {
    log.error({ event: "settlement_coin_transfer_hook_failed", hook: name, err });
  }
}

export type CoinTransferResult = { status: "transferred"; txHash: string | null };

/** Observers for a transfer from signing through finalization. */
export type CoinTransferHooks = {
  /**
   * Fired pre-inclusion — the PAPI `signed` event reports the tx hash as
   * soon as the signer hands the payload to the client (before broadcast,
   * best-block, or finalization). Same hash every subsequent event carries.
   * MUST NOT change payment status; it is purely informational and used
   * to surface the hash to callers (e.g. claim orchestration) ahead of
   * the ~26s GRANDPA-lag interval to inclusion.
   */
  onSubmitted?: (txHash: string) => void | Promise<void>;
  /** The extrinsic is in a best block and dispatched successfully. Fires before the promise resolves. */
  onIncluded?: (txHash: string) => void | Promise<void>;
  /** The including block was finalized. Purely confirmatory. */
  onFinalized?: (txHash: string) => void | Promise<void>;
  /** The transfer was included but never finalized — reorged out, reverted, or the watch died. Must be replayed. */
  onDropped?: (txHash: string, reason: string) => void | Promise<void>;
};

export type CoinReading =
  | { disposition: "missing" }
  | { disposition: "source"; planks: bigint | null; age: number }
  | { disposition: "purse"; planks: bigint | null };

export type CoinSnapshot = {
  /** Same order as the supplied secrets; null planks means an unsupported Coinage instance or a denomination that is not an exact number of planks. */
  coins: CoinReading[];
  decimals: number;
};

type StoredCoin = { instance_id: number; value: number; age: number };
type StoredCoinageInstance = { asset_id: unknown; asset_unit: bigint };

type StorageEntry = { getValue(...keysAndOptions: unknown[]): Promise<unknown> };

interface CoinageUnsafeApi {
  query: {
    Coinage: { CoinsByOwner: StorageEntry; Instances: StorageEntry };
    Assets: { Metadata: StorageEntry };
  };
  tx: { Coinage: { transfer(args: { to: string }): Parameters<typeof encodedCallBytes>[0] } };
  constants: { System: { Version(): Promise<unknown> } };
}

/**
 * Where a claimed coin stands against finality — the evidence chat transfers use:
 * `finalized` (at the finalized head the coin is held by our purse), `pending` (our purse holds it at the best head; finality has
 * not caught up), or `reverted` (the best head no longer shows our purse holding
 * it — the claim was dropped and must be replayed).
 */
export type CoinFinality = "finalized" | "pending" | "reverted";

export interface SettlementChain {
  readonly destinationAddress: string;
  readonly coinMaximumAge: number;
  /** The on-chain account a coin secret controls — the `Coinage.CoinsByOwner` key. */
  coinAddress(coinSecret: Uint8Array): string;
  /** True when the coin still exists on-chain (owned, unspent) and can be claimed. */
  coinPresent(coinSecret: Uint8Array): Promise<boolean>;
  /**
   * Read ownership, value and source age at one block. A coin counts at its purse
   * when the purse holds one, else at its source, never both: the payer knows the
   * source address and can refill it after our claim, which must not hide the
   * purse holding (finality re-checks rely on seeing `purse`).
   */
  readCoins(coinSecrets: readonly Uint8Array[], at?: "best" | "finalized"): Promise<CoinSnapshot>;
  /** Whether this coin's claim into its purse is final; see `CoinFinality`. */
  coinFinality(coinSecret: Uint8Array): Promise<CoinFinality>;
  /**
   * Claims the coin into a settlement-controlled purse account via
   * `Coinage.transfer` under an AsCoin origin — the RFC-0006 top-up: it moves
   * the bearer coin to a key only we control (re-derivable from the settlement
   * mnemonic), preventing double-spend. Sent as an extrinsic-v5 general
   * transaction so the coin, which holds no native balance, pays no fee (see
   * `buildGeneralTransaction`). Throws on dispatch failure.
   *
   * Resolves at **inclusion**, not finalization. GRANDPA on the People chain
   * trails the best block by ~12 blocks (minutes, when block production
   * stalls), and blocking on it stalled the claim job while outliving its
   * lock. The claim attempt ends at inclusion (`confirming`); the settlement
   * worker then polls `coinFinality` and settles once every claim is final.
   * A reorg before that only means the claim must be replayed — which
   * `onDropped` and a `reverted` finality reading report.
   *
   * If inclusion never arrives within `options.inclusionTimeoutMs`, the
   * subscription is released and the coin is reconciled: only this service
   * holds the coin's secret, so a missing `Coinage.CoinsByOwner` entry proves
   * the transfer landed and the promise resolves with `txHash: null`;
   * otherwise it rejects with a timeout error so the claim worker retries.
   */
  transferCoin(coinSecret: Uint8Array, hooks?: CoinTransferHooks): Promise<CoinTransferResult>;
  close(): Promise<void>;
}

export function createSettlementChain(options: {
  rpcUrl: string;
  mnemonic: string;
  accountPath: string;
  coinMaximumAge: number;
  /** Coinage instance backing CASH on this network. */
  coinageInstanceId?: number;
  /**
   * Hard upper bound on how long `transferCoin` waits for inclusion before
   * reconciling against chain state — without it a quiet `submitAndWatch`
   * stalls the claim worker forever and freezes every later payment.
   */
  inclusionTimeoutMs?: number;
  /** Builds the claim extrinsic; tests substitute it to avoid needing real runtime metadata. */
  buildTransaction?: typeof buildGeneralTransaction;
  logger?: EngineLogger;
}): SettlementChain {
  const log = componentLogger(options.logger ?? SILENT_LOGGER, "settlement_chain");
  const inclusionTimeoutMs = options.inclusionTimeoutMs ?? 60_000;
  const coinageInstanceId = options.coinageInstanceId ?? 0;
  const destinationAddress = deriveSettlementAddress(options.mnemonic, options.accountPath);
  const derive = sr25519CreateDerive(entropyToMiniSecret(mnemonicToEntropy(options.mnemonic)));
  let client: PolkadotClient | null = null;
  /** Finality watchers outlive the transfers that spawned them; `close` must not leak them. */
  const finalityWatchers = new Set<Subscription>();

  const connection = (): PolkadotClient => {
    try {
      if (!client) {
        client = createClient(getWsProvider(options.rpcUrl));
        log.info({ event: "settlement_chain_connection_initialized", destinationAddress });
      }
      return client;
    } catch (err) {
      log.error({ event: "settlement_chain_connection_failed", destinationAddress, err });
      throw err;
    }
  };
  const api = (): CoinageUnsafeApi => connection().getUnsafeApi() as unknown as CoinageUnsafeApi;

  /** The metadata is ~0.5 MB; fetch it once per runtime version rather than for every coin. */
  let cachedTxContext: GeneralTxContext | null = null;
  const generalTxContext = async (): Promise<GeneralTxContext> => {
    const chain = connection();
    const version = await (api().constants.System.Version() as Promise<{ spec_version: number; transaction_version: number }>);
    if (cachedTxContext?.specVersion === version.spec_version && cachedTxContext.transactionVersion === version.transaction_version) {
      return cachedTxContext;
    }
    const [block, chainSpec] = await Promise.all([chain.getFinalizedBlock(), chain.getChainSpecData()]);
    cachedTxContext = {
      metadata: await chain.getMetadata(block.hash),
      genesisHash: chainSpec.genesisHash,
      specVersion: version.spec_version,
      transactionVersion: version.transaction_version,
    };
    return cachedTxContext;
  };

  const coinExists = async (coinAddress: string, at: "best" | "finalized" = "best"): Promise<boolean> => {
    try {
      const existing = await api().query.Coinage.CoinsByOwner.getValue(coinAddress, { at });
      const present = existing !== undefined;
      log.debug({ event: "settlement_coin_presence_checked", coinAddress, at, present });
      return present;
    } catch (err) {
      log.error({ event: "settlement_coin_presence_check_failed", coinAddress, at, err });
      throw err;
    }
  };

  /** A fresh settlement-owned account per coin, so no destination ever holds two coins. */
  const purseAccountFor = (coinPublicKey: Uint8Array): string =>
    ss58Address(
      derive(`${options.accountPath}//purse//${bytesToHex(coinPublicKey.subarray(0, 15))}`).publicKey,
    );

  return {
    destinationAddress,
    coinMaximumAge: options.coinMaximumAge,
    coinAddress(coinSecret) {
      return ss58Address(sr25519.getPublicKey(coinSecretToEd25519Bytes(coinSecret)));
    },

    async coinPresent(coinSecret) {
      return coinExists(ss58Address(sr25519.getPublicKey(coinSecretToEd25519Bytes(coinSecret))));
    },

    async readCoins(coinSecrets, at = "best") {
      const chain = connection();
      const block = at === "finalized" ? await chain.getFinalizedBlock() : (await chain.getBestBlocks())[0]!;
      const point = { at: block.hash };
      const { Coinage, Assets } = api().query;
      const instance = await Coinage.Instances.getValue(coinageInstanceId, point) as StoredCoinageInstance | undefined;
      if (!instance) throw new Error(`CASH Coinage instance ${coinageInstanceId} is unavailable`);
      const [metadata, coins] = await Promise.all([
        Assets.Metadata.getValue(instance.asset_id, point) as Promise<{ decimals: number }>,
        Promise.all(coinSecrets.map(async (secret): Promise<CoinReading> => {
          const publicKey = sr25519.getPublicKey(coinSecretToEd25519Bytes(secret));
          const purse = await Coinage.CoinsByOwner.getValue(purseAccountFor(publicKey), point) as StoredCoin | undefined;
          const source = purse ? undefined : await Coinage.CoinsByOwner.getValue(ss58Address(publicKey), point) as StoredCoin | undefined;
          const coin = purse ?? source;
          if (!coin) return { disposition: "missing" };
          // A denomination that is not an exact number of planks is as unsupported as a foreign instance.
          const planks = coin.instance_id === coinageInstanceId ? exactDenominationPlanks(instance.asset_unit, coin.value) : null;
          return source ? { disposition: "source", planks, age: source.age } : { disposition: "purse", planks };
        })),
      ]);
      return { coins, decimals: metadata.decimals };
    },

    async coinFinality(coinSecret) {
      const coinPublicKey = sr25519.getPublicKey(coinSecretToEd25519Bytes(coinSecret));
      const purse = purseAccountFor(coinPublicKey);
      // Only the purse counts. The payer knows the source address and can put another coin
      // on it after the claim, so "source is empty" must not be a condition for settling.
      if (await coinExists(purse, "finalized")) return "finalized";
      return (await coinExists(purse, "best")) ? "pending" : "reverted";
    },

    async transferCoin(coinSecret, hooks) {
      const ed25519Secret = coinSecretToEd25519Bytes(coinSecret);
      const coinPublicKey = sr25519.getPublicKey(ed25519Secret);
      const coinAddress = ss58Address(coinPublicKey);
      const to = purseAccountFor(coinPublicKey);
      log.info({ event: "settlement_coin_transfer_started", coinAddress, to });
      try {
        const tx = api().tx.Coinage.transfer({ to });
        const callBytes = await encodedCallBytes(tx);
        const chain = connection();
        const extrinsic = (options.buildTransaction ?? buildGeneralTransaction)(
          await generalTxContext(),
          callBytes,
          { publicKey: coinPublicKey, sign: (message) => sr25519.sign(message, ed25519Secret) },
          COINAGE_ORIGIN_EXTENSIONS,
        );
        // The node reports no `signed` event for pre-built transactions; emit it so the hash surfaces before inclusion.
        const events = concat(
          of({ type: "signed" as const, txHash: toHex(blake2_256(extrinsic)) }),
          chain.submitAndWatch(extrinsic),
        );
        const txHash = await new Promise<string | null>((resolve, reject) => {
          let subscription: Subscription | null = null;
          let submittedTxHash: string | null = null;
          let includedTxHash: string | null = null;
          /**
           * Synchronous flag — set the moment any path (txBestBlocksState
           * `found: false`, finalized `ok: false`, watcher error) determines
           * the just-included tx is gone, BEFORE any await. A late
           * `onIncluded` continuation that returns from its hook after the
           * drop must observe this flag and reject instead of resolving the
           * inclusion promise; otherwise the caller sees a successful
           * settlement while the DB-recovery `onDropped` callback has
           * already opened the state for replay.
           */
          let dropped = false;
          let watchClosed = false;
          let promiseSettled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;

          const clearInclusionTimer = (): void => {
            if (timer === null) return;
            clearTimeout(timer);
            timer = null;
          };
          const closeWatch = (): void => {
            if (watchClosed) return;
            watchClosed = true;
            clearInclusionTimer();
            if (!subscription) return;
            finalityWatchers.delete(subscription);
            subscription.unsubscribe();
            subscription = null;
          };
          const settleResolve = (value: string | null): void => {
            if (promiseSettled) return;
            promiseSettled = true;
            resolve(value);
          };
          const settleReject = (err: Error): void => {
            if (promiseSettled) return;
            promiseSettled = true;
            reject(err);
          };
          const dropIncluded = async (reason: string): Promise<void> => {
            const droppedTxHash = includedTxHash;
            dropped = true;
            closeWatch();
            if (droppedTxHash) {
              if (!promiseSettled) {
                settleReject(new Error(reason));
              }
              await runHook(log, "onDropped", hooks?.onDropped, droppedTxHash, reason);
              return;
            }
            settleReject(new Error(reason));
          };

          subscription = events.subscribe({
            next: async (event) => {
              if (watchClosed) return;
              if (event.type === "signed") {
                if (submittedTxHash) return;
                submittedTxHash = event.txHash;
                log.info({ event: "settlement_coin_transfer_signed", coinAddress, to, txHash: event.txHash });
                await runHook(log, "onSubmitted", hooks?.onSubmitted, event.txHash);
                return;
              }
              if (event.type === "txBestBlocksState") {
                if (!event.found) {
                  if (includedTxHash) {
                    await dropIncluded("coin transfer dropped from the best-block chain");
                  }
                  return;
                }
                if (!event.ok) {
                  closeWatch();
                  settleReject(new Error(`coin transfer dispatch failed: ${JSON.stringify(event.dispatchError)}`));
                  return;
                }
                if (includedTxHash) return;
                includedTxHash = event.txHash;
                clearInclusionTimer();
                log.info({ event: "settlement_coin_transfer_included", coinAddress, to, txHash: event.txHash });
                await runHook(log, "onIncluded", hooks?.onIncluded, event.txHash);
                if (dropped) {
                  settleReject(new Error("coin transfer dropped before inclusion could resolve"));
                  return;
                }
                settleResolve(event.txHash);
                return;
              }
              if (event.type !== "finalized") return;

              if (!event.ok) {
                const reason = `coin transfer reverted on finalization: ${JSON.stringify(event.dispatchError)}`;
                log.error({
                  event: "settlement_coin_transfer_reverted",
                  coinAddress,
                  to,
                  txHash: event.txHash,
                  dispatchError: event.dispatchError,
                });
                await dropIncluded(reason);
                return;
              }

              if (!includedTxHash) {
                includedTxHash = event.txHash;
                await runHook(log, "onIncluded", hooks?.onIncluded, event.txHash);
                if (dropped) {
                  settleReject(new Error("coin transfer dropped before inclusion could resolve"));
                  return;
                }
                settleResolve(event.txHash);
              }
              closeWatch();
              log.info({ event: "settlement_coin_transfer_completed", coinAddress, to, txHash: event.txHash });
              await runHook(log, "onFinalized", hooks?.onFinalized, event.txHash);
            },
            error: async (err) => {
              if (watchClosed) return;
              // polkadot-api reports the first failure among the blocks it checks,
              // including the finalized block. NoCoin can just mean the coin isn't
              // final yet, so keep the normal retry path.
              const invalidity = describeCoinageInvalidity(err);
              const reason = invalidity ?? (err instanceof Error ? err.message : String(err));
              log.error({
                event: "settlement_coin_transfer_watch_failed",
                coinAddress,
                to,
                included: includedTxHash !== null,
                ...(invalidity === undefined ? { err } : { reason }),
              });
              await dropIncluded(reason);
            },
          });
          if (watchClosed) subscription.unsubscribe();
          else finalityWatchers.add(subscription);

          if (!promiseSettled) {
            timer = setTimeout(() => {
              timer = null;
              if (promiseSettled) return;
              closeWatch();
              log.error({
                event: "settlement_coin_transfer_inclusion_timeout",
                coinAddress,
                to,
                timeoutMs: inclusionTimeoutMs,
                txHash: submittedTxHash,
              });
              settleReject(new Error(`coin transfer not included within ${inclusionTimeoutMs}ms`));
            }, inclusionTimeoutMs);
          }
        });
        return { status: "transferred", txHash };
      } catch (err) {
        log.error({ event: "settlement_coin_transfer_failed", coinAddress, to, err });
        throw err;
      }
    },

    async close() {
      for (const watcher of finalityWatchers) watcher.unsubscribe();
      finalityWatchers.clear();
      if (!client) return;
      try {
        client.destroy();
        client = null;
        log.info({ event: "settlement_chain_connection_closed", destinationAddress });
      } catch (err) {
        log.error({ event: "settlement_chain_close_failed", destinationAddress, err });
        throw err;
      }
    },
  };
}
