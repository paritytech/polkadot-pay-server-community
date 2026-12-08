// SPDX-License-Identifier: GPL-3.0-or-later
import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import type { EngineLogger, PaymentEvent } from "@parity/polkadot-pay-engine";
import { toPaymentJson } from "./payment-json.js";
import { openDatabase } from "./sqlite-store.js";

export const RETRY_DELAYS_MS = [0, 30_000, 120_000, 600_000, 3_600_000, 21_600_000, 86_400_000] as const;

const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_TIMER_INTERVAL_MS = 5_000;
const BATCH_SIZE = 20;

export interface WebhookOutboxOptions {
  databasePath: string;
  url: string;
  secret: string;
  baseUrl: string;
  logger?: EngineLogger;
  timerIntervalMs?: number;
}

export interface WebhookOutbox {
  enqueue(event: PaymentEvent): void;
  flushDue(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

interface DeliveryRow {
  id: string;
  event_id: string;
  payload: string;
  attempt_count: number;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    delivered_at INTEGER,
    failed_at INTEGER,
    last_error TEXT
  );
  CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries (next_attempt_at)
    WHERE delivered_at IS NULL AND failed_at IS NULL;
`;

function newId(prefix: string): string {
  return `${prefix}${randomBytes(16).toString("hex")}`;
}

export function signWebhookBody(secret: string, body: string, timestampSeconds: number): string {
  const digest = createHmac("sha256", secret).update(`${timestampSeconds}.${body}`).digest("hex");
  return `t=${timestampSeconds},v1=${digest}`;
}

export function createWebhookOutbox(options: WebhookOutboxOptions): WebhookOutbox {
  const { url, secret, baseUrl, logger } = options;
  const database: Database = openDatabase(options.databasePath);
  database.run(SCHEMA);

  const insertDelivery = database.query(
    "INSERT INTO webhook_deliveries (id, event_id, payload, attempt_count, next_attempt_at) VALUES (?, ?, ?, 0, ?)",
  );
  const selectDue = database.query<DeliveryRow, [number, number]>(
    `SELECT id, event_id, payload, attempt_count FROM webhook_deliveries
     WHERE delivered_at IS NULL AND failed_at IS NULL AND next_attempt_at <= ?
     ORDER BY next_attempt_at ASC, id ASC LIMIT ?`,
  );
  const markDelivered = database.query("UPDATE webhook_deliveries SET delivered_at = ?, last_error = NULL WHERE id = ?");
  const markRetry = database.query(
    "UPDATE webhook_deliveries SET attempt_count = ?, next_attempt_at = ?, last_error = ? WHERE id = ?",
  );
  const markFailed = database.query(
    "UPDATE webhook_deliveries SET attempt_count = ?, failed_at = ?, last_error = ? WHERE id = ?",
  );

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<void> | null = null;
  let flushAgain = false;
  let closed = false;

  async function send(delivery: DeliveryRow): Promise<void> {
    const timestampSeconds = Math.floor(Date.now() / 1000);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "payment-processor-event-id": delivery.event_id,
          "payment-processor-signature": signWebhookBody(secret, delivery.payload, timestampSeconds),
        },
        body: delivery.payload,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status >= 200 && response.status < 300) {
        markDelivered.run(Date.now(), delivery.id);
        logger?.info({ event: "webhook delivered", eventId: delivery.event_id, attempts: delivery.attempt_count + 1 });
        return;
      }
      recordFailure(delivery, `HTTP ${response.status}`);
    } catch (error) {
      recordFailure(delivery, error instanceof Error ? error.message : String(error));
    }
  }

  function recordFailure(delivery: DeliveryRow, reason: string): void {
    const attempts = delivery.attempt_count + 1;
    const delay = RETRY_DELAYS_MS[attempts];
    if (delay === undefined) {
      markFailed.run(attempts, Date.now(), reason, delivery.id);
      logger?.error({ event: "webhook given up", eventId: delivery.event_id, attempts, reason });
      return;
    }
    markRetry.run(attempts, Date.now() + delay, reason, delivery.id);
    logger?.warn({ event: "webhook failed, will retry", eventId: delivery.event_id, attempts, reason, retryInMs: delay });
  }

  async function drain(): Promise<void> {
    for (;;) {
      flushAgain = false;
      const due = selectDue.all(Date.now(), BATCH_SIZE);
      for (const delivery of due) await send(delivery);
      if (due.length === 0 && !flushAgain) return;
    }
  }

  function flushDue(): Promise<void> {
    if (closed) return Promise.resolve();
    if (inFlight) {
      flushAgain = true;
      return inFlight;
    }
    inFlight = drain().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  function flushInBackground(): void {
    flushDue().catch((error: unknown) => {
      logger?.error({ event: "webhook flush failed", error: error instanceof Error ? error.message : String(error) });
    });
  }

  return {
    enqueue(event) {
      const eventId = newId("evt_");
      const payload = JSON.stringify({
        id: eventId,
        object: "event",
        type: event.type,
        created_at: new Date(event.at).toISOString(),
        data: { object: toPaymentJson(event.payment, baseUrl) },
      });
      insertDelivery.run(newId("whd_"), eventId, payload, Date.now());
      flushInBackground();
    },

    flushDue,

    start() {
      if (timer) return;
      timer = setInterval(flushInBackground, options.timerIntervalMs ?? DEFAULT_TIMER_INTERVAL_MS);
      flushInBackground();
    },

    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await inFlight;
      closed = true;
      database.close();
    },
  };
}
