// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import type { Database } from "../../db/client";
import { logger } from "../../lib/logger";
import {
  listPaymentsAwaitingFinality,
  listUnclaimedPaymentsForSettlement,
  reclaimStalePaymentSettlements,
} from "../../modules/payments/payments.repo";
import type { SettlementQueue } from "./settlement.queue";

const log = logger.child({ component: "settlement_worker" });

export type SettlementWorker = {
  tick: () => Promise<void>;
  start: () => void;
  stop: () => void;
};

export type SettlementWorkerOptions = {
  queue: SettlementQueue;
  intervalMs?: number;
  /** How often confirming payments are checked for finality; claims finalize ~30s after inclusion. */
  finalityIntervalMs?: number;
  batchSize?: number;
  leaseMs?: number;
};

export function createSettlementWorker(db: Database, options: SettlementWorkerOptions): SettlementWorker {
  const { queue } = options;
  const intervalMs = options.intervalMs ?? 20_000;
  const finalityIntervalMs = options.finalityIntervalMs ?? 3_000;
  const batchSize = options.batchSize ?? 10;
  const leaseMs = options.leaseMs ?? 5 * 60_000;

  let timer: ReturnType<typeof setInterval> | null = null;
  let finalityTimer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let checkingFinality = false;

  const confirmFinality = async (): Promise<void> => {
    if (checkingFinality) return;
    checkingFinality = true;
    try {
      for (const payment of await listPaymentsAwaitingFinality(db, batchSize)) {
        try {
          await queue.confirmFinality(payment.id);
        } catch (err) {
          log.error({ event: "settlement_finality_check_failed", paymentId: payment.id, err });
        }
      }
    } finally {
      checkingFinality = false;
    }
  };

  const tick = async (): Promise<void> => {
    if (running) {
      log.debug({ event: "settlement_poll_skipped", reason: "already_running" });
      return;
    }

    running = true;
    const startedAt = Date.now();
    let recoveredCount = 0;
    let pendingCount = 0;
    let enqueuedCount = 0;
    log.debug({ event: "settlement_poll_started", batchSize, leaseMs });

    try {
      recoveredCount = await reclaimStalePaymentSettlements(db, Date.now() - leaseMs);
      if (recoveredCount > 0) {
        log.warn({ event: "settlement_stale_leases_recovered", recoveredCount });
      }

      const pending = await listUnclaimedPaymentsForSettlement(db, batchSize);
      pendingCount = pending.length;
      for (const payment of pending) {
        await queue.enqueue(payment.id);
        enqueuedCount += 1;
      }
      await confirmFinality();

      log.debug({
        event: "settlement_poll_completed",
        recoveredCount,
        pendingCount,
        enqueuedCount,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      log.error({
        event: "settlement_poll_failed",
        err,
        recoveredCount,
        pendingCount,
        enqueuedCount,
        durationMs: Date.now() - startedAt,
      });
      throw err;
    } finally {
      running = false;
    }
  };

  return {
    tick,
    start: () => {
      if (timer) return;
      timer = setInterval(() => void tick(), intervalMs);
      finalityTimer = setInterval(() => {
        confirmFinality().catch((err) => log.error({ event: "settlement_finality_poll_failed", err }));
      }, finalityIntervalMs);
      void tick();
      log.info({ event: "settlement_poll_scheduler_started", intervalMs, finalityIntervalMs, batchSize, leaseMs });
    },
    stop: () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (finalityTimer) {
        clearInterval(finalityTimer);
        finalityTimer = null;
      }
      log.info({ event: "settlement_poll_scheduler_stopped" });
    },
  };
}
