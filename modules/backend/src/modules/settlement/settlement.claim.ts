// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import type { Database } from "../../db/client";
import { logger } from "../../lib/logger";
import {
  failPaymentSettlement,
  findPaymentByIdAnyMerchant,
  leasePaymentForSettlement,
  markPaymentConfirmingIfComplete,
  markPaymentSettled,
  parkConfirmingPayment,
  recordSubmittedClaimTxHash,
  recordIncludedPaymentCoin,
  releasePaymentSettlement,
  removeIncludedPaymentCoin,
  reopenConfirmingPayment,
  reservePaymentCoins,
  touchPaymentSettlementLease,
} from "../../modules/payments/payments.repo";
import type { PaymentRecord } from "../../modules/payments/payments.types";
import type { CoinSnapshot, SettlementChain } from "./settlement.chain";
import { splitSealedCoins } from "./settlement.coins";
import { cashCents, formatPlanks } from "./settlement.value";

const log = logger.child({ component: "settlement_claim" });

/** Non-0x inclusion marker for a coin proven absent on chain after an inclusion timeout; keeps the confirming/settled coin-count gate complete without attributing a tx hash. */
const RECONCILED_COIN_MARKER = "reconciled:absent-on-chain";

export type SettlementEventType =
  | "payment.settling"
  | "payment.confirming"
  | "payment.settled"
  | "payment.failed";

export type ClaimDeps = {
  db: Database;
  chain: SettlementChain;
  maxAttempts: number;
  leaseHeartbeatMs: number;
  notify?: (paymentId: string, type: SettlementEventType) => Promise<void>;
  /** How long one attempt waits for the payer's coin-funding transfers to appear on chain (default 30s, mirroring the host app's detection window). */
  coinDetectWindowMs?: number;
  /** Poll interval within the detection window (default 3s). */
  coinDetectPollMs?: number;
};
const delay = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

async function emitSettlementEvent(deps: Pick<ClaimDeps, "notify">, paymentId: string, type: SettlementEventType): Promise<void> {
  if (!deps.notify) return;
  try {
    await deps.notify(paymentId, type);
  } catch (err) {
    log.error({ event: "settlement_event_emit_failed", paymentId, type, err });
  }
}

async function failClaim(deps: FinalityDeps, paymentId: string, message: string, reason?: string): Promise<void> {
  if (!(await failPaymentSettlement(deps.db, paymentId, message))) return;
  log.warn({ event: "settlement_claim_failed", paymentId, reason, message });
  await emitSettlementEvent(deps, paymentId, "payment.failed");
}

/** Null when a coin secret cannot be turned into an address; retrying cannot fix that. */
function deriveCoinAddresses(chain: SettlementChain, coins: readonly Uint8Array[]): string[] | null {
  try {
    return coins.map((coin) => chain.coinAddress(coin));
  } catch (err) {
    log.warn({ event: "settlement_coin_address_derivation_failed", err });
    return null;
  }
}

/**
 * One coin may back only one payment. Reserves this payment's coins and fails it
 * when any is already reserved by another payment; returns false in that case.
 */
async function reserveCoinsOrFail(deps: FinalityDeps, payment: PaymentRecord, coinAddresses: string[]): Promise<boolean> {
  const taken = await reservePaymentCoins(deps.db, payment.id, coinAddresses, Date.now());
  if (taken.length === 0) return true;
  log.warn({ event: "settlement_claim_coin_reused", paymentId: payment.id, coinAddresses: taken });
  await failClaim(deps, payment.id, "Payment includes a coin already used for another payment", "coin_reused");
  return false;
}

function checkCoinValue(payment: PaymentRecord, snapshot: CoinSnapshot): { error: string } | { excess: boolean; worth: string } {
  let planks = 0n;
  for (const coin of snapshot.coins) {
    if (coin.disposition === "missing") continue;
    if (coin.planks === null) return { error: "Payment includes funds in an unsupported currency" };
    planks += coin.planks;
  }
  const available = planks * 100n;
  const required = cashCents(payment.amount) * 10n ** BigInt(snapshot.decimals);
  const worth = formatPlanks(planks, snapshot.decimals);
  if (available < required) return { error: `Coins worth ${worth}, payment needs ${payment.amount}` };
  return { excess: available > required, worth };
}

interface TransitionQueue {
  enqueue(op: () => Promise<void>): Promise<void>;
  drain(): Promise<void>;
}

/**
 * Single, per-payment FIFO that serializes every claim-time DB mutation
 * and lifecycle emission. Coin hook callbacks can fire in arbitrary order
 * across the Promise.allSettled goroutines; without this queue an
 * `onDropped` for coin A could resolve and reopen before coin B's aggregate
 * confirmation gate committed, leaving B's confirmation covered by a status
 * row already overwritten by retry-or-fail.
 */
function createTransitionQueue(): TransitionQueue {
  let tail: Promise<void> = Promise.resolve();
  const failures: unknown[] = [];
  return {
    enqueue(op) {
      const next = tail.then(op);
      tail = next.catch((err) => {
        failures.push(err);
      });
      return next;
    },
    async drain() {
      await tail;
      if (failures.length > 0) throw failures[0];
    },
  };
}

async function retryOrFail(
  deps: ClaimDeps,
  payment: PaymentRecord,
  message: string,
  reason: string,
  err?: unknown,
): Promise<void> {
  const attempt = payment.claim_attempts + 1;
  if (attempt >= deps.maxAttempts) {
    await failClaim(deps, payment.id, message);
    log.error({
      event: "settlement_claim_failed",
      paymentId: payment.id,
      attempt,
      maxAttempts: deps.maxAttempts,
      reason,
      err,
    });
  } else {
    await releasePaymentSettlement(deps.db, payment.id, message);
    log.warn({
      event: "settlement_claim_retry_scheduled",
      paymentId: payment.id,
      attempt,
      maxAttempts: deps.maxAttempts,
      reason,
      err,
    });
  }
}

export async function settlePaymentClaim(deps: ClaimDeps, payment: PaymentRecord): Promise<void> {
  const { db, chain } = deps;
  if (payment.status === "settled" || payment.status === "failed") {
    log.error({
      event: "settlement_claim_skipped_terminal",
      paymentId: payment.id,
      status: payment.status,
    });
    return;
  }
  const attempt = payment.claim_attempts + 1;
  if (!payment.coins_enc) {
    await failClaim(deps, payment.id, "no coins to settle");
    log.error({
      event: "settlement_claim_failed",
      paymentId: payment.id,
      attempt,
      maxAttempts: deps.maxAttempts,
      reason: "coins_missing",
    });
    return;
  }

  const coins = splitSealedCoins(payment.coins_enc);
  const inclusionSet = payment.claim_included_coins;
  const coinAddresses = deriveCoinAddresses(chain, coins);
  if (!coinAddresses) {
    await failClaim(deps, payment.id, "Payment includes a malformed coin", "coin_malformed");
    return;
  }
  if (new Set(coinAddresses).size !== coins.length) {
    await failClaim(deps, payment.id, "Payment includes the same coin more than once");
    return;
  }
  const coinCountToTransfer = coinAddresses.filter((address) => !(address in inclusionSet)).length;
  log.info({
    event: "settlement_claim_started",
    paymentId: payment.id,
    attempt,
    maxAttempts: deps.maxAttempts,
    coinCount: coins.length,
    coinCountToTransfer,
    inclusionCount: Object.keys(inclusionSet).length,
    destinationAddress: chain.destinationAddress,
  });

  let heartbeat: NodeJS.Timeout | undefined;
  const transitions = createTransitionQueue();
  try {
    heartbeat = setInterval(() => {
      touchPaymentSettlementLease(db, payment.id, Date.now()).catch((err) => {
        log.error({ event: "settlement_lease_heartbeat_failed", paymentId: payment.id, err });
      });
    }, deps.leaseHeartbeatMs);

    try {
      if (!(await reserveCoinsOrFail(deps, payment, coinAddresses))) return;
      const detectDeadline = Date.now() + (deps.coinDetectWindowMs ?? 30_000);
      let snapshot: CoinSnapshot;
      while (true) {
        snapshot = await chain.readCoins(coins);
        let expiredAges: number[] | undefined;
        let hasMissing = false;
        let hasUnsupported = false;
        for (const coin of snapshot.coins) {
          if (coin.disposition === "missing") {
            hasMissing = true;
            continue;
          }
          if (coin.disposition === "source" && coin.age >= chain.coinMaximumAge) {
            (expiredAges ??= []).push(coin.age);
          }
          if (coin.planks === null) hasUnsupported = true;
        }
        if (expiredAges) {
          await failClaim(
            deps,
            payment.id,
            `coins_too_old: coin ages ${expiredAges.join(", ")} (maximum age ${chain.coinMaximumAge})`,
            "coins_too_old",
          );
          return;
        }
        if (hasUnsupported) {
          await failClaim(deps, payment.id, "Payment includes funds in an unsupported currency");
          return;
        }
        if (!hasMissing) break;
        if (Date.now() >= detectDeadline) {
          const missing = coinAddresses.filter((_, index) => snapshot.coins[index]!.disposition === "missing");
          log.warn({
            event: "settlement_claim_coins_not_detected",
            paymentId: payment.id,
            attempt,
            maxAttempts: deps.maxAttempts,
            missingCoinAddresses: missing,
          });
          throw new Error(
            `${missing.length} of ${coins.length} coins not yet on chain — the payer's coin transfers may still be in flight; will retry`,
          );
        }
        await delay(deps.coinDetectPollMs ?? 3_000);
      }
      const valuation = checkCoinValue(payment, snapshot);
      if ("error" in valuation) {
        await failClaim(deps, payment.id, valuation.error);
        return;
      }
      if (valuation.excess) {
        log.info({ event: "settlement_claim_overpaid", paymentId: payment.id, worth: valuation.worth, amount: payment.amount });
      }
      // Purse balances contribute to the same total on every attempt, even if an earlier
      // attempt recorded inclusion. A recorded transaction is not itself evidence of value.
      const transferable: Uint8Array[] = [];
      for (const [index, coin] of coins.entries()) {
        const address = coinAddresses[index]!;
        if (address in inclusionSet) continue;
        if (snapshot.coins[index]!.disposition === "purse") {
          await recordIncludedPaymentCoin(db, payment.id, address, RECONCILED_COIN_MARKER);
        } else {
          transferable.push(coin);
        }
      }
      const stale = await findPaymentByIdAnyMerchant(db, payment.id);
      if (!stale || (stale.status !== "settling" && stale.status !== "confirming")) {
        log.error({
          event: "settlement_claim_aborted_stale",
          paymentId: payment.id,
          status: stale?.status ?? "not_found",
        });
        return;
      }
      const results = await Promise.allSettled(
        transferable.map(async (coin) => {
          const coinAddress = chain.coinAddress(coin);
          const result = await chain.transferCoin(coin, {
            onSubmitted: async (txHash) => {
              try {
                await recordSubmittedClaimTxHash(db, payment.id, coinAddress, txHash);
              } catch (err) {
                log.error({
                  event: "settlement_claim_submitted_hash_record_failed",
                  paymentId: payment.id,
                  txHash,
                  err,
                });
              }
            },
            onIncluded: async (txHash) => {
              await transitions.enqueue(async () => {
                await touchPaymentSettlementLease(db, payment.id, Date.now());
                await recordIncludedPaymentCoin(db, payment.id, coinAddress, txHash);
                const transitioned = await markPaymentConfirmingIfComplete(db, payment.id, txHash, Date.now());
                if (!transitioned) return;
                await emitSettlementEvent(deps, payment.id, "payment.confirming");
                log.info({ event: "settlement_claim_confirming", paymentId: payment.id, txHash });
              });
            },
            onFinalized: (txHash) => {
              log.info({ event: "settlement_claim_finalized", paymentId: payment.id, txHash });
            },
            onDropped: async (txHash, reason) => {
              await transitions.enqueue(async () => {
                const removed = await removeIncludedPaymentCoin(db, payment.id, coinAddress, txHash);
                log.error({
                  event: "settlement_claim_transfer_dropped",
                  paymentId: payment.id,
                  txHash,
                  reason,
                  removed,
                });
                if (!removed) {
                  log.error({
                    event: "settlement_drop_ignored_payment_settled",
                    paymentId: payment.id,
                    txHash,
                    reason,
                    note: "drop signal arrived after settlement; state was NOT reverted; operator should reconcile the coin on chain",
                  });
                  return;
                }
                const reopened = await reopenConfirmingPayment(db, payment.id, reason);
                if (!reopened) {
                  log.error({
                    event: "settlement_drop_ignored_payment_settled",
                    paymentId: payment.id,
                    txHash,
                    reason,
                    note: "drop signal arrived after settlement; state was NOT reverted; operator should reconcile the coin on chain",
                  });
                  return;
                }
                await emitSettlementEvent(deps, payment.id, "payment.settling");
              });
            },
          });
          await touchPaymentSettlementLease(db, payment.id, Date.now());
          await transitions.enqueue(async () => {
            await recordIncludedPaymentCoin(db, payment.id, coinAddress, result.txHash ?? RECONCILED_COIN_MARKER);
          });
          return result;
        }),
      );
      await transitions.drain();
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (rejected) throw rejected.reason;
      await transitions.enqueue(async () => {
        const previous = await parkConfirmingPayment(db, payment.id, payment.claim_tx_hash, Date.now());
        // Coins already held by their purses fire no `onIncluded`, so this may be the first confirmation.
        if (previous === "settling") await emitSettlementEvent(deps, payment.id, "payment.confirming");
      });
      await transitions.drain();
      log.info({
        event: "settlement_claim_completed",
        paymentId: payment.id,
        attempt,
        coinCount: coins.length,
        transferredCount: transferable.length,
        purseRecoveredCount: coinCountToTransfer - transferable.length,
        txHash: payment.claim_tx_hash,
      });
    } catch (err) {
      await transitions.drain();
      await retryOrFail(
        deps,
        payment,
        err instanceof Error ? err.message : String(err),
        "coin_transfer_failed",
        err,
      );
      return;
    }
  } finally {
    clearInterval(heartbeat);
  }
}

export type FinalityDeps = Pick<ClaimDeps, "db" | "chain" | "notify">;

/**
 * Moves a parked `confirming` payment to its final state, mirroring chat's
 * `claimed` → `claimedFinalized`: settles once every coin's claim is in a
 * finalized block, and reopens the claim if any coin's claim left the best
 * chain. Otherwise leaves it for the next poll.
 */
export async function confirmPaymentFinality(deps: FinalityDeps, paymentId: string): Promise<void> {
  const { db, chain } = deps;
  const payment = await findPaymentByIdAnyMerchant(db, paymentId);
  if (!payment || payment.status !== "confirming" || payment.settling_since !== null || !payment.coins_enc) return;

  const coins = splitSealedCoins(payment.coins_enc);
  const coinAddresses = deriveCoinAddresses(chain, coins);
  if (!coinAddresses) {
    await failClaim(deps, payment.id, "Payment includes a malformed coin", "coin_malformed");
    return;
  }
  // Reachable for `confirming` rows parked before the duplicate check existed.
  if (new Set(coinAddresses).size !== coins.length) {
    await failClaim(deps, payment.id, "Payment includes the same coin more than once");
    return;
  }

  const readings = await Promise.all(coins.map(async (coin) => ({ coin, finality: await chain.coinFinality(coin) })));
  const reverted = readings.flatMap((reading, index) => (reading.finality === "reverted" ? [coinAddresses[index]!] : []));
  if (reverted.length > 0) {
    for (const coinAddress of reverted) {
      const txHash = payment.claim_included_coins[coinAddress];
      if (txHash !== undefined) await removeIncludedPaymentCoin(db, payment.id, coinAddress, txHash);
    }
    const reopened = await reopenConfirmingPayment(db, payment.id, `${reverted.length} claim(s) no longer on chain`);
    log.warn({ event: "settlement_claim_reverted", paymentId: payment.id, revertedCoinAddresses: reverted, reopened });
    if (reopened) await emitSettlementEvent(deps, payment.id, "payment.settling");
    return;
  }
  if (readings.some((reading) => reading.finality !== "finalized")) return;

  // Recheck the actual finalized holdings, not the preflight snapshot: a best-block
  // reorganization can replace a coin, and older confirming payments had no preflight.
  const snapshot = await chain.readCoins(coins, "finalized");
  if (snapshot.coins.some((coin) => coin.disposition !== "purse")) return;
  const valuation = checkCoinValue(payment, snapshot);
  if ("error" in valuation) {
    await failClaim(deps, payment.id, valuation.error);
    return;
  }

  // Rows parked before coin reservations existed hold none yet.
  if (!(await reserveCoinsOrFail(deps, payment, coinAddresses))) return;
  if (!(await markPaymentSettled(db, payment.id, Date.now()))) return;
  log.info({ event: "settlement_claim_settled", paymentId: payment.id, coinCount: coins.length });
  await emitSettlementEvent(deps, payment.id, "payment.settled");
}

export async function claimPaymentById(deps: ClaimDeps, paymentId: string): Promise<void> {
  try {
    const lease = await leasePaymentForSettlement(deps.db, paymentId, Date.now());
    if (!lease.leased) {
      log.debug({ event: "settlement_claim_skipped", paymentId, reason: "lease_not_acquired" });
      return;
    }
    if (lease.firstLease) await emitSettlementEvent(deps, paymentId, "payment.settling");

    const payment = await findPaymentByIdAnyMerchant(deps.db, paymentId);
    if (!payment) {
      log.warn({ event: "settlement_claim_skipped", paymentId, reason: "payment_not_found" });
      return;
    }

    await settlePaymentClaim(deps, payment);
  } catch (err) {
    log.error({ event: "settlement_claim_error", paymentId, err });
    throw err;
  }
}
