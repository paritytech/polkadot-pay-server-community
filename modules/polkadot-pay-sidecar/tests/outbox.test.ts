// SPDX-License-Identifier: GPL-3.0-or-later
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createWebhookOutbox, eventForStatusChange, type WebhookOutbox } from "../src/outbox.js";
import { createSqliteStore, openDatabase } from "../src/sqlite-store.js";
import { removeDatabaseFiles, sampleRecord, sampleView, temporaryDatabasePath } from "./support.js";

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
  let outboxes: WebhookOutbox[];
  let databases: Database[];
  let receiver: ReturnType<typeof startReceiver>;

  const open = (url = receiver.url) => {
    const database = openDatabase(path);
    databases.push(database);
    const outbox = createWebhookOutbox({ database, url, secret: SECRET, baseUrl: BASE_URL });
    outboxes.push(outbox);
    return outbox;
  };

  const close = async (outbox: WebhookOutbox) => {
    await outbox.stop();
    databases[outboxes.indexOf(outbox)]!.close();
  };

  beforeEach(() => {
    path = temporaryDatabasePath();
    outboxes = [];
    databases = [];
    receiver = startReceiver([200]);
  });

  afterEach(async () => {
    for (const outbox of outboxes) await outbox.stop();
    for (const database of databases) database.close();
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

  test("counts the successful attempt on the delivered row", async () => {
    const subject = open();
    subject.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });
    await subject.flushDue();

    expect(readDeliveries(path)).toMatchObject([{ attempt_count: 1, last_error: null }]);
  });

  test("delivers events in the order they were enqueued", async () => {
    const subject = open();
    const types = ["payment.received", "payment.settling", "payment.confirming", "payment.settled"] as const;
    for (const type of types) subject.enqueue({ type, payment: sampleView(), at: 1_700_000_000_000 });
    await subject.flushDue();

    expect(receiver.received.map(({ body }) => JSON.parse(body).type)).toEqual([...types]);
  });

  test("stop gives up on a receiver that never answers, leaving the row due for the next start", async () => {
    const hanging = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    try {
      const subject = open(`http://127.0.0.1:${hanging.port}/webhook`);
      subject.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });
      const flushing = subject.flushDue();
      await Bun.sleep(50);

      const started = Date.now();
      await subject.stop();
      await flushing;

      expect(Date.now() - started).toBeLessThan(2_000);
      expect(readDeliveries(path)).toMatchObject([{ attempt_count: 0, delivered_at: null, failed_at: null, last_error: null }]);
    } finally {
      await hanging.stop(true);
    }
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

  test("a redirect is a failed attempt: nothing is re-sent to the target and the row stays undelivered", async () => {
    const elsewhere = startReceiver([200]);
    const redirecting = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 307, headers: { location: elsewhere.url } }),
    });
    try {
      const subject = open(`http://127.0.0.1:${redirecting.port}/webhook`);
      subject.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });
      await subject.flushDue();

      expect(elsewhere.received).toHaveLength(0);
      expect(readDeliveries(path)).toMatchObject([{ attempt_count: 1, delivered_at: null, failed_at: null, last_error: "HTTP 307" }]);
    } finally {
      await redirecting.stop(true);
      await elsewhere.server.stop(true);
    }
  });

  test("a delivered row is not sent again after reopening the database", async () => {
    const first = open();
    first.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });
    await first.flushDue();
    await close(first);
    expect(receiver.received).toHaveLength(1);

    const second = open();
    await second.flushDue();

    expect(receiver.received).toHaveLength(1);
  });

  test("an undelivered row is sent after reopening the database", async () => {
    const unreachable = open("http://127.0.0.1:1/webhook");
    unreachable.enqueue({ type: "payment.settled", payment: sampleView(), at: Date.now() });
    await unreachable.flushDue();
    await close(unreachable);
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

describe("webhook rows are written with the status change", () => {
  let path: string;
  let store: ReturnType<typeof createSqliteStore>;
  let outbox: WebhookOutbox;

  beforeEach(() => {
    path = temporaryDatabasePath();
    store = createSqliteStore(path);
    outbox = createWebhookOutbox({ database: store.database, url: "http://127.0.0.1:1/never", secret: SECRET, baseUrl: BASE_URL });
    store.onStatusChange((record) => {
      const event = eventForStatusChange(record, 1_700_000_000_000);
      if (event !== null) outbox.enqueue(event);
    });
  });

  afterEach(async () => {
    await outbox.stop();
    store.close();
    removeDatabaseFiles(path);
  });

  const deliveryTypes = () =>
    store.database
      .query<{ payload: string }, []>("SELECT payload FROM webhook_deliveries ORDER BY rowid")
      .all()
      .map(({ payload }) => JSON.parse(payload).type);

  test("each stored status change leaves exactly one delivery row, other writes leave none", async () => {
    await store.insert(sampleRecord({ id: "alpha" }));
    expect(deliveryTypes()).toEqual([]);

    let record = (await store.get("alpha"))!;
    expect(await store.replaceIfVersion({ ...record, status: "received" }, 0)).toBe(true);
    record = (await store.get("alpha"))!;
    expect(await store.replaceIfVersion({ ...record, claimAttempts: 1 }, 1)).toBe(true);
    expect(await store.replaceIfVersion({ ...record, status: "settled" }, 0)).toBe(false);
    record = (await store.get("alpha"))!;
    expect(await store.replaceIfVersion({ ...record, status: "settling" }, 2)).toBe(true);

    expect(deliveryTypes()).toEqual(["payment.received", "payment.settling"]);
  });

  test("a failure while writing the delivery row leaves the payment as it was", async () => {
    await store.insert(sampleRecord({ id: "alpha" }));
    store.database.run("ALTER TABLE webhook_deliveries RENAME TO webhook_deliveries_moved");
    const record = (await store.get("alpha"))!;

    await expect(store.replaceIfVersion({ ...record, status: "settled" }, 0)).rejects.toThrow();

    expect(await store.get("alpha")).toEqual(record);
  });
});

describe("eventForStatusChange", () => {
  test.each([
    ["received", "payment.received"],
    ["settling", "payment.settling"],
    ["confirming", "payment.confirming"],
    ["settled", "payment.settled"],
    ["failed", "payment.failed"],
    ["expired", "payment.expired"],
    ["canceled", "payment.canceled"],
  ] as const)("a payment stored as %s is announced as %s", (status, type) => {
    expect(eventForStatusChange(sampleRecord({ id: "p", status }), 42)).toMatchObject({ type, at: 42, payment: { id: "p", status } });
  });

  test("a pending payment is not announced", () => {
    expect(eventForStatusChange(sampleRecord({ status: "pending" }), 42)).toBeNull();
  });

  test("the event never carries the payment's sealed secrets", () => {
    const event = eventForStatusChange(sampleRecord({ status: "received", privateKeySealed: "sealed-key", coinSecretsSealed: "sealed-coins" }), 42);
    expect(JSON.stringify(event)).not.toContain("sealed");
  });
});
