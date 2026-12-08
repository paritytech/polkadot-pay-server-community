// SPDX-License-Identifier: GPL-3.0-or-later
import { bytesToHex } from "@noble/hashes/utils.js";
import { AmountError, buildChequeDeeplink, generatePaymentKeypair, MAX_AMOUNT, parseAmount, topicHex } from "@parity/polkadot-pay";

import type { SettlementChain } from "./chain/settlement.chain.js";
import { joinCoinSecrets } from "./coins.js";
import { PaymentInputError } from "./errors.js";
import { idempotentPaymentId, newPaymentId } from "./ids.js";
import { componentLogger, SILENT_LOGGER } from "./logger.js";
import { acceptsCheques, findCheque } from "./receive.js";
import { confirmFinality, runClaim, type SettlementContext } from "./settle.js";
import { transitionPayment, type Decide } from "./transition.js";
import {
  DEFAULT_EXPIRES_IN_SECONDS,
  MAX_EXPIRES_IN_SECONDS,
  MIN_EXPIRES_IN_SECONDS,
  type CreatePaymentInput,
  type EngineCapabilities,
  type EngineLogger,
  type EngineTimings,
  type PaymentEngine,
  type PaymentEvent,
  type PaymentEventType,
  type PaymentRecord,
  type PaymentStore,
  type PaymentView,
  type SecretBox,
  type StatementSource,
} from "./types.js";
import { toPaymentView } from "./view.js";

export interface PaymentEngineOptions {
  network: string;
  store: PaymentStore;
  statements: StatementSource;
  secrets: SecretBox;
  chain?: SettlementChain;
  logger?: EngineLogger;
  maxClaimAttempts?: number;
  timings?: Partial<EngineTimings>;
  now?: () => number;
}

export const DEFAULT_ENGINE_TIMINGS: EngineTimings = {
  sweepIntervalMs: 15_000,
  settlementPollMs: 20_000,
  finalityPollMs: 3_000,
  claimRetryBaseMs: 5_000,
  coinDetectWindowMs: 30_000,
  coinDetectPollMs: 3_000,
};

const DEFAULT_MAX_CLAIM_ATTEMPTS = 5;
const SETTLEMENT_POLL_BATCH = 100;
const EVERY_PAYMENT = Number.MAX_SAFE_INTEGER;

type EventListener = (event: PaymentEvent) => void | Promise<void>;

function normalizeAmount(input: string): string {
  try {
    return parseAmount(input.trim());
  } catch (err) {
    if (!(err instanceof AmountError)) throw err;
    if (err.reason === "too_large") {
      throw new PaymentInputError("amount_too_large", `Amount must be ${MAX_AMOUNT.toFixed(2)} or less.`, "amount");
    }
    const message = err.reason === "zero" ? "Amount must be greater than zero." : "Amount must be a decimal with up to two places.";
    throw new PaymentInputError("invalid_amount", message, "amount");
  }
}

function normalizeExpiresIn(expiresInSeconds: number | undefined): number {
  if (expiresInSeconds === undefined) return DEFAULT_EXPIRES_IN_SECONDS;
  const inRange = Number.isInteger(expiresInSeconds) && expiresInSeconds >= MIN_EXPIRES_IN_SECONDS && expiresInSeconds <= MAX_EXPIRES_IN_SECONDS;
  if (inRange) return expiresInSeconds;
  throw new PaymentInputError(
    "invalid_expires_in",
    `expiresInSeconds must be an integer between ${MIN_EXPIRES_IN_SECONDS} and ${MAX_EXPIRES_IN_SECONDS}.`,
    "expiresInSeconds",
  );
}

function sameIdempotentPayment(existing: PaymentRecord, amount: string): PaymentView {
  if (existing.amount !== amount) {
    throw new PaymentInputError("idempotency_conflict", "idempotentId already used for a payment with a different amount.", "idempotentId");
  }
  return toPaymentView(existing);
}

export function createPaymentEngine(options: PaymentEngineOptions): PaymentEngine {
  const { store, statements, secrets, chain } = options;
  const log = componentLogger(options.logger ?? SILENT_LOGGER, "payment_engine");
  const timings: EngineTimings = { ...DEFAULT_ENGINE_TIMINGS, ...options.timings };
  const clock = options.now ?? Date.now;
  const listeners = new Set<EventListener>();
  const listeningTopics = new Map<string, string>();
  const jobs = new Map<string, Promise<void>>();
  const queuedClaims = new Set<string>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const ticks = new Set<Promise<void>>();
  let intervals: ReturnType<typeof setInterval>[] = [];
  let running = false;

  async function emit(type: PaymentEventType, record: PaymentRecord): Promise<void> {
    const event: PaymentEvent = { type, payment: toPaymentView(record), at: clock() };
    for (const listener of [...listeners]) {
      try {
        await listener(event);
      } catch (err) {
        log.error({ event: "payment_event_listener_failed", type, paymentId: record.id, err });
      }
    }
  }

  function runExclusive(paymentId: string, work: () => Promise<void>): void {
    const job = (jobs.get(paymentId) ?? Promise.resolve())
      .then(work)
      .catch((err: unknown) => log.error({ event: "payment_job_failed", paymentId, err }))
      .finally(() => {
        if (jobs.get(paymentId) === job) jobs.delete(paymentId);
      });
    jobs.set(paymentId, job);
  }

  function track(tick: () => Promise<void>, name: string): Promise<void> {
    const promise = tick()
      .catch((err: unknown) => log.error({ event: "engine_tick_failed", tick: name, err }))
      .finally(() => ticks.delete(promise));
    ticks.add(promise);
    return promise;
  }

  const settlement: SettlementContext | null = chain
    ? {
        store,
        chain,
        secrets,
        log,
        maxClaimAttempts: options.maxClaimAttempts ?? DEFAULT_MAX_CLAIM_ATTEMPTS,
        timings,
        now: clock,
        transition: (paymentId: string, decide: Decide) => transitionPayment(store, paymentId, decide),
        emit,
        isStopping: () => !running,
        requestClaim,
      }
    : null;

  function requestClaim(paymentId: string): void {
    if (!running || !settlement || queuedClaims.has(paymentId)) return;
    clearTimeout(retryTimers.get(paymentId));
    retryTimers.delete(paymentId);
    queuedClaims.add(paymentId);
    runExclusive(paymentId, async () => {
      queuedClaims.delete(paymentId);
      if (!running) return;
      const outcome = await runClaim(settlement, paymentId);
      if (outcome && running) scheduleRetry(paymentId, outcome.retryAfterAttempt);
    });
  }

  function scheduleRetry(paymentId: string, attempt: number): void {
    const delayMs = timings.claimRetryBaseMs * 2 ** Math.max(0, attempt - 1);
    clearTimeout(retryTimers.get(paymentId));
    retryTimers.set(
      paymentId,
      setTimeout(() => {
        retryTimers.delete(paymentId);
        requestClaim(paymentId);
      }, delayMs),
    );
  }

  async function receiveStatements(paymentId: string, hexStatements: string[]): Promise<void> {
    const record = await store.get(paymentId);
    if (!record || !acceptsCheques(record, clock())) return;
    let privateKey: Uint8Array;
    try {
      privateKey = secrets.open(record.privateKeySealed!);
    } catch (err) {
      log.error({ event: "payment_private_key_unreadable", paymentId, err });
      return;
    }
    let cheque: ReturnType<typeof findCheque>;
    try {
      cheque = findCheque(record, privateKey, hexStatements, log);
    } finally {
      privateKey.fill(0);
    }
    if (!cheque) return;
    const coinSecretsSealed = secrets.seal(joinCoinSecrets(cheque.coins));
    const receivedAt = clock();
    const received = await transitionPayment(store, paymentId, (current) =>
      acceptsCheques(current, receivedAt)
        ? {
            ...current,
            status: "received",
            paidAmount: cheque.amount,
            coinCount: cheque.coins.length,
            coinSecretsSealed,
            privateKeySealed: null,
            receivedAt,
          }
        : null,
    );
    if (!received) return;
    stopListening(received.after.topicHex);
    log.info({ event: "payment_received", paymentId, late: received.before.status !== "pending" });
    await emit("payment.received", received.after);
    requestClaim(paymentId);
  }

  function listen(record: PaymentRecord): void {
    if (listeningTopics.has(record.topicHex)) return;
    listeningTopics.set(record.topicHex, record.id);
    statements.subscribe(record.topicHex, (hexStatements) => {
      runExclusive(record.id, () => receiveStatements(record.id, hexStatements));
    });
  }

  function stopListening(topic: string): void {
    if (!listeningTopics.delete(topic)) return;
    statements.unsubscribe(topic);
  }

  async function expireIfDue(paymentId: string, now: number): Promise<void> {
    const expired = await transitionPayment(store, paymentId, (current) =>
      current.status === "pending" && current.expiresAt <= now ? { ...current, status: "expired" } : null,
    );
    if (expired) await emit("payment.expired", expired.after);
  }

  async function forgetKeyAfterLateWindow(paymentId: string, now: number): Promise<void> {
    await transitionPayment(store, paymentId, (current) =>
      current.privateKeySealed !== null && current.status !== "pending" && !acceptsCheques(current, now)
        ? { ...current, privateKeySealed: null }
        : null,
    );
  }

  async function sweep(): Promise<void> {
    const now = clock();
    for (const [topic, paymentId] of [...listeningTopics]) {
      await expireIfDue(paymentId, now);
      await forgetKeyAfterLateWindow(paymentId, now);
      const current = await store.get(paymentId);
      if (!current || !acceptsCheques(current, now)) stopListening(topic);
    }
  }

  async function pollSettlement(): Promise<void> {
    if (!settlement) return;
    for (const record of await store.listOldestByStatus(["received", "settling"], SETTLEMENT_POLL_BATCH)) {
      if (!jobs.has(record.id) && !retryTimers.has(record.id)) requestClaim(record.id);
    }
  }

  async function pollFinality(): Promise<void> {
    if (!settlement) return;
    for (const record of await store.listOldestByStatus(["confirming"], SETTLEMENT_POLL_BATCH)) {
      if (!jobs.has(record.id)) runExclusive(record.id, () => confirmFinality(settlement, record.id));
    }
  }

  async function resumeListening(): Promise<void> {
    const now = clock();
    for (const record of await store.listOldestByStatus(["pending", "expired", "canceled"], EVERY_PAYMENT)) {
      if (record.status === "pending" || acceptsCheques(record, now)) listen(record);
      else if (record.privateKeySealed !== null) await forgetKeyAfterLateWindow(record.id, now);
    }
  }

  async function insertPayment(input: CreatePaymentInput, amount: string): Promise<PaymentView> {
    const now = clock();
    const id = input.idempotentId === undefined ? newPaymentId(now) : idempotentPaymentId(input.idempotentId);
    const displayName = input.displayName?.trim() || null;
    const keypair = generatePaymentKeypair();
    const record: PaymentRecord = {
      id,
      status: "pending",
      amount,
      displayName,
      reference: input.reference ?? null,
      metadata: structuredClone(input.metadata ?? {}),
      topicHex: topicHex(id),
      deeplink: buildChequeDeeplink({ id, amount, publicKey: keypair.publicKey, name: displayName ?? undefined }),
      publicKeyHex: bytesToHex(keypair.publicKey),
      privateKeySealed: secrets.seal(keypair.privateKey),
      coinSecretsSealed: null,
      coinCount: null,
      paidAmount: null,
      claimTxByCoinAddress: {},
      claimAttempts: 0,
      lastError: null,
      createdAt: now,
      expiresAt: now + normalizeExpiresIn(input.expiresInSeconds) * 1000,
      receivedAt: null,
      completedAt: null,
      canceledAt: null,
      version: 0,
    };
    try {
      await store.insert(record);
    } catch (err) {
      const existing = input.idempotentId === undefined ? null : await store.get(id);
      if (existing) return sameIdempotentPayment(existing, amount);
      throw err;
    }
    listen(record);
    log.info({ event: "payment_created", paymentId: id, amount });
    return toPaymentView(record);
  }

  return {
    async start() {
      if (running) return;
      running = true;
      try {
        statements.start();
        await resumeListening();
        await track(sweep, "sweep");
        await track(pollSettlement, "settlement");
        await track(pollFinality, "finality");
      } catch (err) {
        // Leave the engine startable again instead of half running.
        running = false;
        for (const topic of [...listeningTopics.keys()]) stopListening(topic);
        statements.stop();
        throw err;
      }
      // A stop() that arrived while the first sweep ran has already declared the engine stopped.
      if (!running) return;
      intervals = [
        setInterval(() => void track(sweep, "sweep"), timings.sweepIntervalMs),
        ...(settlement
          ? [
              setInterval(() => void track(pollSettlement, "settlement"), timings.settlementPollMs),
              setInterval(() => void track(pollFinality, "finality"), timings.finalityPollMs),
            ]
          : []),
      ];
    },

    async stop() {
      if (!running) return;
      running = false;
      for (const interval of intervals) clearInterval(interval);
      intervals = [];
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      for (const topic of [...listeningTopics.keys()]) stopListening(topic);
      statements.stop();
      while (jobs.size > 0 || ticks.size > 0) await Promise.all([...jobs.values(), ...ticks]);
    },

    async createPayment(input) {
      const amount = normalizeAmount(input.amount);
      normalizeExpiresIn(input.expiresInSeconds);
      if (input.idempotentId !== undefined && input.idempotentId.trim() === "") {
        throw new PaymentInputError("invalid_idempotent_id", "idempotentId must not be empty.", "idempotentId");
      }
      if (input.idempotentId !== undefined) {
        const existing = await store.get(idempotentPaymentId(input.idempotentId));
        if (existing) return sameIdempotentPayment(existing, amount);
      }
      return insertPayment(input, amount);
    },

    async getPayment(id) {
      const record = await store.get(id);
      return record ? toPaymentView(record) : null;
    },

    async cancelPayment(id) {
      const canceled = await transitionPayment(store, id, (current) =>
        current.status === "pending" ? { ...current, status: "canceled", canceledAt: clock() } : null,
      );
      if (canceled) {
        await emit("payment.canceled", canceled.after);
        return toPaymentView(canceled.after);
      }
      const current = await store.get(id);
      if (!current) return null;
      throw new PaymentInputError("payment_not_cancelable", `Only pending payments can be canceled; this one is ${current.status}.`);
    },

    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    capabilities(): EngineCapabilities {
      return {
        network: options.network,
        settlementEnabled: settlement !== null,
        maxAmount: MAX_AMOUNT.toFixed(2),
        minExpiresInSeconds: MIN_EXPIRES_IN_SECONDS,
        maxExpiresInSeconds: MAX_EXPIRES_IN_SECONDS,
      };
    },
  };
}
