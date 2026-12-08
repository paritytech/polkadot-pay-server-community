// SPDX-License-Identifier: GPL-3.0-or-later
import type { CoinSnapshot, SettlementChain } from "./chain/settlement.chain.js";
import { cashCents, formatPlanks } from "./chain/settlement.value.js";
import { splitCoinSecrets } from "./coins.js";
import type { Decide, Transition } from "./transition.js";
import type {
  EngineLogger,
  EngineTimings,
  PaymentEventType,
  PaymentRecord,
  PaymentStatus,
  PaymentStore,
  SecretBox,
} from "./types.js";

export const RECONCILED_COIN_MARKER = "reconciled:absent-on-chain";

const CLAIMING_STATUSES: readonly PaymentStatus[] = ["settling", "confirming"];

export interface SettlementContext {
  store: PaymentStore;
  chain: SettlementChain;
  secrets: SecretBox;
  log: EngineLogger;
  maxClaimAttempts: number;
  timings: EngineTimings;
  now: () => number;
  transition(paymentId: string, decide: Decide): Promise<Transition | null>;
  emit(type: PaymentEventType, record: PaymentRecord): Promise<void>;
  isStopping(): boolean;
  requestClaim(paymentId: string): void;
}

export type ClaimOutcome = { retryAfterAttempt: number } | null;

class SettlementFailure extends Error {}

class ClaimAbandoned extends Error {}

interface PaymentCoins {
  coins: Uint8Array[];
  addresses: string[];
}

function loadCoins(ctx: SettlementContext, record: PaymentRecord): PaymentCoins {
  if (record.coinSecretsSealed === null) throw new SettlementFailure("no coins to settle");
  const coins = splitCoinSecrets(ctx.secrets.open(record.coinSecretsSealed));
  let addresses: string[];
  try {
    addresses = coins.map((coin) => ctx.chain.coinAddress(coin));
  } catch (err) {
    ctx.log.warn({ event: "settlement_coin_address_derivation_failed", paymentId: record.id, err });
    throw new SettlementFailure("Payment includes a malformed coin");
  }
  if (new Set(addresses).size !== coins.length) throw new SettlementFailure("Payment includes the same coin more than once");
  return { coins, addresses };
}

async function reserveCoins(ctx: SettlementContext, paymentId: string, addresses: readonly string[]): Promise<void> {
  const { heldByOtherPayments } = await ctx.store.reserveCoins(paymentId, addresses);
  if (heldByOtherPayments.length === 0) return;
  ctx.log.warn({ event: "settlement_coin_reused", paymentId, coinAddresses: heldByOtherPayments });
  throw new SettlementFailure("Payment includes a coin already used for another payment");
}

function valueShortfall(amount: string, snapshot: CoinSnapshot): string | null {
  let planks = 0n;
  for (const coin of snapshot.coins) {
    if (coin.disposition === "missing") continue;
    if (coin.planks === null) return "Payment includes funds in an unsupported currency";
    planks += coin.planks;
  }
  if (planks * 100n >= cashCents(amount) * 10n ** BigInt(snapshot.decimals)) return null;
  return `Coins worth ${formatPlanks(planks, snapshot.decimals)}, payment needs ${amount}`;
}

async function readCoinsOnceFunded(ctx: SettlementContext, paymentId: string, payment: PaymentCoins): Promise<CoinSnapshot> {
  const { chain, timings } = ctx;
  const extraReads = Math.ceil(timings.coinDetectWindowMs / Math.max(1, timings.coinDetectPollMs));
  for (let read = 0; ; read += 1) {
    if (ctx.isStopping()) throw new ClaimAbandoned("engine stopped");
    const snapshot = await chain.readCoins(payment.coins);
    if (snapshot.coins.length !== payment.coins.length) {
      throw new Error(`chain returned ${snapshot.coins.length} coin readings for ${payment.coins.length} coins`);
    }
    const tooOld = snapshot.coins.flatMap((coin) => (coin.disposition === "source" && coin.age >= chain.coinMaximumAge ? [coin.age] : []));
    if (tooOld.length > 0) {
      throw new SettlementFailure(`coins_too_old: coin ages ${tooOld.join(", ")} (maximum age ${chain.coinMaximumAge})`);
    }
    if (snapshot.coins.some((coin) => coin.disposition !== "missing" && coin.planks === null)) {
      throw new SettlementFailure("Payment includes funds in an unsupported currency");
    }
    const missing = payment.addresses.filter((_, index) => snapshot.coins[index]!.disposition === "missing");
    if (missing.length === 0) return snapshot;
    if (read >= extraReads) {
      ctx.log.warn({ event: "settlement_coins_not_detected", paymentId, missingCoinAddresses: missing });
      throw new Error(`${missing.length} of ${payment.coins.length} coins not yet on chain; will retry`);
    }
    await new Promise((resolve) => setTimeout(resolve, timings.coinDetectPollMs));
  }
}

function createSerialQueue() {
  let tail: Promise<void> = Promise.resolve();
  const failures: unknown[] = [];
  return {
    run(op: () => Promise<void>): Promise<void> {
      const next = tail.then(op);
      tail = next.catch((err: unknown) => {
        failures.push(err);
      });
      return next;
    },
    async drain(): Promise<void> {
      await tail;
      if (failures.length > 0) throw failures[0];
    },
  };
}

async function recordInclusions(ctx: SettlementContext, paymentId: string, addresses: readonly string[], included: Record<string, string>): Promise<void> {
  const changed = await ctx.transition(paymentId, (current) => {
    if (!CLAIMING_STATUSES.includes(current.status)) return null;
    const claimTxByCoinAddress = { ...current.claimTxByCoinAddress, ...included };
    const complete = addresses.every((address) => address in claimTxByCoinAddress);
    const status = current.status === "settling" && complete ? "confirming" : current.status;
    const unchanged = status === current.status && Object.entries(included).every(([address, tx]) => current.claimTxByCoinAddress[address] === tx);
    if (unchanged) return null;
    return { ...current, claimTxByCoinAddress, status, lastError: status === "confirming" ? null : current.lastError };
  });
  if (changed?.before.status === "settling" && changed.after.status === "confirming") {
    ctx.log.info({ event: "settlement_claim_confirming", paymentId });
    await ctx.emit("payment.confirming", changed.after);
  }
}

async function dropInclusion(ctx: SettlementContext, paymentId: string, address: string, txHash: string, reason: string): Promise<void> {
  const changed = await ctx.transition(paymentId, (current) => {
    if (!CLAIMING_STATUSES.includes(current.status) || current.claimTxByCoinAddress[address] !== txHash) return null;
    const { [address]: _dropped, ...claimTxByCoinAddress } = current.claimTxByCoinAddress;
    if (current.status === "settling") return { ...current, claimTxByCoinAddress };
    return { ...current, claimTxByCoinAddress, status: "settling", claimAttempts: current.claimAttempts + 1, lastError: reason };
  });
  if (!changed) {
    const current = await ctx.store.get(paymentId);
    ctx.log.error({ event: "settlement_claim_dropped_without_replay", paymentId, status: current?.status, coinAddress: address, txHash, reason });
    return;
  }
  ctx.log.warn({ event: "settlement_claim_dropped", paymentId, txHash, reason });
  if (changed.before.status !== "confirming") return;
  await ctx.emit("payment.settling", changed.after);
  ctx.requestClaim(paymentId);
}

async function claimCoins(ctx: SettlementContext, record: PaymentRecord): Promise<void> {
  const payment = loadCoins(ctx, record);
  await reserveCoins(ctx, record.id, payment.addresses);
  const snapshot = await readCoinsOnceFunded(ctx, record.id, payment);
  const shortfall = valueShortfall(record.amount, snapshot);
  if (shortfall) throw new SettlementFailure(shortfall);

  const inPurse: Record<string, string> = {};
  const transfers: { coin: Uint8Array; address: string }[] = [];
  payment.coins.forEach((coin, index) => {
    const address = payment.addresses[index]!;
    if (address in record.claimTxByCoinAddress) return;
    if (snapshot.coins[index]!.disposition === "purse") inPurse[address] = RECONCILED_COIN_MARKER;
    else transfers.push({ coin, address });
  });
  if (Object.keys(inPurse).length > 0) await recordInclusions(ctx, record.id, payment.addresses, inPurse);

  const current = await ctx.store.get(record.id);
  if (!current || !CLAIMING_STATUSES.includes(current.status)) return;
  if (ctx.isStopping()) throw new ClaimAbandoned("engine stopped");

  const queue = createSerialQueue();
  const results = await Promise.allSettled(
    transfers.map(async ({ coin, address }) => {
      const result = await ctx.chain.transferCoin(coin, {
        onIncluded: (txHash) => queue.run(() => recordInclusions(ctx, record.id, payment.addresses, { [address]: txHash })),
        onDropped: (txHash, reason) => queue.run(() => dropInclusion(ctx, record.id, address, txHash, reason)),
      });
      await queue.run(() => recordInclusions(ctx, record.id, payment.addresses, { [address]: result.txHash ?? RECONCILED_COIN_MARKER }));
    }),
  );
  await queue.drain();
  const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (rejected) throw rejected.reason;

  await recordInclusions(ctx, record.id, payment.addresses, {});
  const parked = await ctx.store.get(record.id);
  if (parked?.status === "settling" && !payment.addresses.every((address) => address in parked.claimTxByCoinAddress)) {
    throw new Error("claim ended with coins not recorded as included");
  }
  ctx.log.info({ event: "settlement_claim_completed", paymentId: record.id, transferredCount: transfers.length });
}

/**
 * Gives the payer back every coin this payment never claimed. `failed` is final, so nothing would ever retry a failed
 * release and the event must not depend on it: an error is logged and the caller goes on to emit.
 */
async function releaseUnclaimedCoins(ctx: SettlementContext, failed: PaymentRecord): Promise<void> {
  try {
    await ctx.store.releaseCoinsExcept(failed.id, Object.keys(failed.claimTxByCoinAddress));
  } catch (err) {
    ctx.log.error({ event: "settlement_coin_release_failed", paymentId: failed.id, err });
  }
}

export async function failPayment(ctx: SettlementContext, paymentId: string, message: string): Promise<void> {
  const changed = await ctx.transition(paymentId, (current) =>
    CLAIMING_STATUSES.includes(current.status)
      ? { ...current, status: "failed", lastError: message, completedAt: ctx.now(), claimAttempts: current.claimAttempts + 1, coinSecretsSealed: null }
      : null,
  );
  if (!changed) return;
  await releaseUnclaimedCoins(ctx, changed.after);
  ctx.log.warn({ event: "settlement_failed", paymentId, message });
  await ctx.emit("payment.failed", changed.after);
}

async function recordClaimError(ctx: SettlementContext, paymentId: string, err: unknown): Promise<ClaimOutcome> {
  const message = err instanceof Error ? err.message : String(err);
  const changed = await ctx.transition(paymentId, (current) => {
    if (current.status !== "settling") return null;
    const claimAttempts = current.claimAttempts + 1;
    if (claimAttempts >= ctx.maxClaimAttempts) {
      return { ...current, status: "failed", claimAttempts, lastError: message, completedAt: ctx.now(), coinSecretsSealed: null };
    }
    return { ...current, claimAttempts, lastError: message };
  });
  if (!changed) {
    ctx.log.warn({ event: "settlement_claim_error_after_confirmation", paymentId, err });
    return null;
  }
  if (changed.after.status === "failed") {
    await releaseUnclaimedCoins(ctx, changed.after);
    ctx.log.error({ event: "settlement_failed", paymentId, attempts: changed.after.claimAttempts, err });
    await ctx.emit("payment.failed", changed.after);
    return null;
  }
  ctx.log.warn({ event: "settlement_claim_retry_scheduled", paymentId, attempt: changed.after.claimAttempts, err });
  return { retryAfterAttempt: changed.after.claimAttempts };
}

async function enterSettling(ctx: SettlementContext, paymentId: string): Promise<PaymentRecord | null> {
  const changed = await ctx.transition(paymentId, (current) =>
    current.status === "received" ? { ...current, status: "settling" } : null,
  );
  if (changed) {
    await ctx.emit("payment.settling", changed.after);
    return changed.after;
  }
  const current = await ctx.store.get(paymentId);
  return current?.status === "settling" ? current : null;
}

export async function runClaim(ctx: SettlementContext, paymentId: string): Promise<ClaimOutcome> {
  const record = await enterSettling(ctx, paymentId);
  if (!record) return null;
  try {
    await claimCoins(ctx, record);
  } catch (err) {
    if (err instanceof ClaimAbandoned) return null;
    if (err instanceof SettlementFailure) {
      await failPayment(ctx, paymentId, err.message);
      return null;
    }
    return recordClaimError(ctx, paymentId, err);
  }
  await settleAtBestBlock(ctx, paymentId);
  return null;
}

async function reopenDroppedClaims(ctx: SettlementContext, paymentId: string, dropped: readonly string[]): Promise<void> {
  const changed = await ctx.transition(paymentId, (current) => {
    if (current.status !== "confirming") return null;
    const claimTxByCoinAddress = { ...current.claimTxByCoinAddress };
    for (const address of dropped) delete claimTxByCoinAddress[address];
    return {
      ...current,
      status: "settling",
      claimTxByCoinAddress,
      claimAttempts: current.claimAttempts + 1,
      lastError: `${dropped.length} claim(s) no longer on the best chain`,
    };
  });
  if (!changed) return;
  ctx.log.warn({ event: "settlement_claim_dropped_before_settlement", paymentId, droppedCoinAddresses: dropped });
  await ctx.emit("payment.settling", changed.after);
  ctx.requestClaim(paymentId);
}

export async function settleAtBestBlock(ctx: SettlementContext, paymentId: string): Promise<void> {
  const record = await ctx.store.get(paymentId);
  if (!record || record.status !== "confirming") return;
  try {
    const payment = loadCoins(ctx, record);
    const snapshot = await ctx.chain.readCoins(payment.coins, "best");
    if (snapshot.coins.length !== payment.coins.length) {
      throw new Error(`chain returned ${snapshot.coins.length} coin readings for ${payment.coins.length} coins`);
    }
    const notInPurse = payment.addresses.filter((_, index) => snapshot.coins[index]!.disposition !== "purse");
    if (notInPurse.length > 0) {
      await reopenDroppedClaims(ctx, paymentId, notInPurse);
      return;
    }
    const shortfall = valueShortfall(record.amount, snapshot);
    if (shortfall) throw new SettlementFailure(shortfall);
    await reserveCoins(ctx, paymentId, payment.addresses);
  } catch (err) {
    if (!(err instanceof SettlementFailure)) throw err;
    await failPayment(ctx, paymentId, err.message);
    return;
  }
  const settled = await ctx.transition(paymentId, (current) =>
    current.status === "confirming" ? { ...current, status: "settled", completedAt: ctx.now(), lastError: null } : null,
  );
  if (!settled) return;
  ctx.log.info({ event: "settlement_settled", paymentId });
  await ctx.emit("payment.settled", settled.after);
}
