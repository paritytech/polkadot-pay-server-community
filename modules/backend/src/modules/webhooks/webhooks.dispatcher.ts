// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { open } from "../../lib/crypto";
import type { Database } from "../../db/client";
import {
  claimWebhookDelivery,
  listDueWebhookDeliveries,
  markWebhookDeliveryFailed,
  markWebhookDeliveryRetry,
  markWebhookDeliverySuccess,
  WEBHOOK_DELIVERIES_CHANNEL,
} from "./webhooks.repo";
import { signPayload } from "./webhooks.sign";

/** How long a delivery stays claimed by the instance sending it; longer than the 10 s request timeout. */
const DELIVERY_LEASE_MS = 30_000;

const RETRY_DELAYS_MS = [0, 30_000, 120_000, 600_000, 3_600_000, 21_600_000, 86_400_000] as const;

export class WebhookDispatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private unlisten: (() => Promise<void>) | null = null;
  private running = false;
  private flushAgain = false;

  constructor(
    private readonly db: Database,
    private readonly intervalMs = 5_000,
    private readonly batchSize = 20,
  ) {}

  /**
   * Sends each new delivery as soon as the transaction that queued it commits. The timer is the fallback: it picks
   * up retries, and anything queued while this process wasn't listening.
   */
  async start(): Promise<void> {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.flushDue();
    }, this.intervalMs);
    this.unlisten = await this.db.listen(WEBHOOK_DELIVERIES_CHANNEL, () => {
      void this.flushDue();
    });
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const unlisten = this.unlisten;
    this.unlisten = null;
    await unlisten?.();
  }

  async flushDue(now?: number): Promise<void> {
    if (this.running) {
      // A delivery committed mid-flush may have missed this round's query; run once more when it ends.
      this.flushAgain = true;
      return;
    }
    this.running = true;
    try {
      // A full batch means more may be due; keep going as long as a round finds deliveries this flush hasn't tried.
      const tried = new Set<string>();
      let moreDue: boolean;
      do {
        this.flushAgain = false;
        const cutoff = now ?? Date.now();
        const due = await listDueWebhookDeliveries(this.db, cutoff, this.batchSize);
        const fresh = due.filter((delivery) => !tried.has(delivery.id));
        for (const delivery of fresh) {
          tried.add(delivery.id);
          // Every instance wakes on the same notification; only the one that claims a delivery sends it.
          if (!(await claimWebhookDelivery(this.db, delivery.id, cutoff, Date.now() + DELIVERY_LEASE_MS))) continue;
          await this.deliverOne(delivery.id, delivery.endpoint_url, delivery.endpoint_secret_enc, delivery.event_payload, delivery.attempt_count);
        }
        moreDue = due.length === this.batchSize && fresh.length > 0;
      } while (this.flushAgain || moreDue);
    } finally {
      this.running = false;
    }
  }

  private async deliverOne(
    deliveryId: string,
    endpointUrl: string,
    endpointSecretEnc: string,
    payload: string,
    priorAttempts: number,
  ): Promise<void> {
    const timestampSeconds = Math.floor(Date.now() / 1000);
    const signature = signPayload(open(endpointSecretEnc), payload, timestampSeconds);

    try {
      const response = await fetch(endpointUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "payment-processor-signature": signature,
          "payment-processor-event-id": JSON.parse(payload).id as string,
        },
        body: payload,
        signal: AbortSignal.timeout(10_000),
      });

      if (response.status >= 200 && response.status < 300) {
        await markWebhookDeliverySuccess(this.db, deliveryId, response.status, Date.now());
        return;
      }

      await this.scheduleRetry(deliveryId, priorAttempts, response.status, `HTTP ${response.status}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.scheduleRetry(deliveryId, priorAttempts, null, message);
    }
  }

  private async scheduleRetry(
    deliveryId: string,
    priorAttempts: number,
    statusCode: number | null,
    lastError: string,
  ): Promise<void> {
    const nextAttemptCount = priorAttempts + 1;
    if (nextAttemptCount >= RETRY_DELAYS_MS.length) {
      await markWebhookDeliveryFailed(this.db, deliveryId, statusCode, lastError);
      return;
    }
    await markWebhookDeliveryRetry(
      this.db,
      deliveryId,
      statusCode,
      lastError,
      Date.now() + RETRY_DELAYS_MS[nextAttemptCount],
    );
  }
}
