// SPDX-License-Identifier: GPL-3.0-or-later
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createWebhookOutbox, type WebhookOutbox } from "../src/outbox.js";
import { removeDatabaseFiles, sampleView, temporaryDatabasePath } from "./support.js";

const SECRET = "whsec_test_secret";
const BASE_URL = "https://pay.example.test";

interface ReceivedRequest {
  headers: Headers;
  body: string;
}

function startReceiver(statuses: number[]) {
  const received: ReceivedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      received.push({ headers: request.headers, body: await request.text() });
      const status = statuses[Math.min(received.length - 1, statuses.length - 1)] ?? 200;
      return new Response("ok", { status });
    },
  });
  return { received, server, url: `http://127.0.0.1:${server.port}/webhook` };
}

function makeDeliveriesDue(path: string): void {
  const database = new Database(path);
  database.run("UPDATE webhook_deliveries SET next_attempt_at = 0 WHERE delivered_at IS NULL");
  database.close();
}

function readDeliveries(path: string) {
  const database = new Database(path, { readonly: true });
  const rows = database
    .query<{ attempt_count: number; delivered_at: number | null; failed_at: number | null; last_error: string | null }, []>(
      "SELECT attempt_count, delivered_at, failed_at, last_error FROM webhook_deliveries",
    )
    .all();
  database.close();
  return rows;
}

describe("webhook outbox", () => {
  let path: string;
  let outbox: WebhookOutbox | null;
  let receiver: ReturnType<typeof startReceiver>;

  const open = (url = receiver.url) => {
    outbox = createWebhookOutbox({ databasePath: path, url, secret: SECRET, baseUrl: BASE_URL });
    return outbox;
  };

  beforeEach(() => {
    path = temporaryDatabasePath();
    outbox = null;
    receiver = startReceiver([200]);
  });

  afterEach(async () => {
    await outbox?.stop();
    await receiver.server.stop(true);
    removeDatabaseFiles(path);
  });

  test("delivers the event in the server's shape with a verifiable signature", async () => {
    const view = sampleView({ id: "pay1", status: "settled", paidAmount: "12.50", coinCount: 2, completedAt: 1_700_000_100_000 });
    const subject = open();

    subject.enqueue({ type: "payment.settled", payment: view, at: 1_700_000_100_000 });
    await subject.flushDue();

    expect(receiver.received).toHaveLength(1);
    const { headers, body } = receiver.received[0]!;
    const event = JSON.parse(body);
    expect(event.id).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(event.object).toBe("event");
    expect(event.type).toBe("payment.settled");
    expect(event.created_at).toBe("2023-11-14T22:15:00.000Z");
    expect(event.data.object.id).toBe("pay1");
    expect(event.data.object.status).toBe("settled");
    expect(event.data.object.paid).toEqual({ amount: "12.50", coin_count: 2 });
    expect(event.data.object.payment_url).toBe(`${BASE_URL}/pay/pay1`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("payment-processor-event-id")).toBe(event.id);

    const signature = headers.get("payment-processor-signature")!;
    const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature);
    expect(match).not.toBeNull();
    const expected = createHmac("sha256", SECRET).update(`${match![1]}.${body}`).digest("hex");
    expect(match![2]).toBe(expected);
    expect(Math.abs(Number(match![1]) - Date.now() / 1000)).toBeLessThan(10);
  });

  test("retries after a non-2xx answer, then stops once delivered", async () => {
    receiver.server.stop(true);
    receiver = startReceiver([500, 200]);
    const subject = open();

    subject.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });
    await subject.flushDue();
    expect(receiver.received).toHaveLength(1);
    expect(readDeliveries(path)).toMatchObject([{ attempt_count: 1, delivered_at: null, failed_at: null, last_error: "HTTP 500" }]);

    await subject.flushDue();
    expect(receiver.received).toHaveLength(1);

    makeDeliveriesDue(path);
    await subject.flushDue();
    expect(receiver.received).toHaveLength(2);
    expect(receiver.received[1]!.headers.get("payment-processor-event-id")).toBe(
      receiver.received[0]!.headers.get("payment-processor-event-id"),
    );
    expect(readDeliveries(path)[0]!.delivered_at).not.toBeNull();

    makeDeliveriesDue(path);
    await subject.flushDue();
    expect(receiver.received).toHaveLength(2);
  });

  test("a delivered row is not sent again after reopening the database", async () => {
    const first = open();
    first.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });
    await first.flushDue();
    await first.stop();
    expect(receiver.received).toHaveLength(1);

    const second = open();
    await second.flushDue();

    expect(receiver.received).toHaveLength(1);
  });

  test("an undelivered row is sent after reopening the database", async () => {
    const unreachable = open("http://127.0.0.1:1/webhook");
    unreachable.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });
    await unreachable.flushDue();
    await unreachable.stop();
    expect(receiver.received).toHaveLength(0);
    makeDeliveriesDue(path);

    const reopened = open();
    await reopened.flushDue();

    expect(receiver.received).toHaveLength(1);
    expect(readDeliveries(path)[0]!.delivered_at).not.toBeNull();
  });

  test("gives up after the last retry delay", async () => {
    receiver.server.stop(true);
    receiver = startReceiver([503]);
    const subject = open();
    subject.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });

    for (let round = 0; round < 7; round += 1) {
      await subject.flushDue();
      makeDeliveriesDue(path);
    }
    await subject.flushDue();

    expect(receiver.received).toHaveLength(7);
    expect(readDeliveries(path)).toMatchObject([{ attempt_count: 7, delivered_at: null, last_error: "HTTP 503" }]);
    expect(readDeliveries(path)[0]!.failed_at).not.toBeNull();
  });
});
