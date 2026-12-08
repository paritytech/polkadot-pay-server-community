// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from "bun:test";
import { generatePaymentKeypair, topicHex } from "@parity/polkadot-pay";
import { bytesToHex } from "@noble/hashes/utils.js";

import { createPaymentEngine } from "../src/engine.js";
import { transitionPayment } from "../src/transition.js";
import { PaymentInputError } from "../src/errors.js";
import { createSecretBox } from "../src/secret-box.js";
import { createMemoryStore } from "../src/stores/memory.js";
import type { PaymentEngine, PaymentEvent, PaymentEventType, PaymentStore, PaymentView } from "../src/types.js";
import { chequeStatement, coinSecret, FakeChain, FakeStatements } from "./helpers/fakes.js";

const SECRETS = createSecretBox(new Uint8Array(32).fill(9));
const HOUR_MS = 60 * 60 * 1000;
const FAST_TIMINGS = {
  sweepIntervalMs: 10,
  settlementPollMs: 10,
  finalityPollMs: 10,
  claimRetryBaseMs: 5,
  coinDetectWindowMs: 20,
  coinDetectPollMs: 5,
};

const running: PaymentEngine[] = [];

afterEach(async () => {
  for (const engine of running.splice(0)) await engine.stop();
});

interface Harness {
  engine: PaymentEngine;
  store: PaymentStore;
  statements: FakeStatements;
  events: PaymentEvent[];
  clock: { now: number };
  typesFor(paymentId: string): PaymentEventType[];
}

async function startEngine(options: { chain?: FakeChain; store?: PaymentStore; maxClaimAttempts?: number; clock?: { now: number } } = {}): Promise<Harness> {
  const store = options.store ?? createMemoryStore();
  const statements = new FakeStatements();
  const clock = options.clock ?? { now: Date.UTC(2026, 0, 1) };
  const events: PaymentEvent[] = [];
  const engine = createPaymentEngine({
    network: "test-network",
    store,
    statements,
    secrets: SECRETS,
    chain: options.chain,
    maxClaimAttempts: options.maxClaimAttempts,
    timings: FAST_TIMINGS,
    now: () => clock.now,
  });
  engine.onEvent((event) => {
    events.push(event);
  });
  await engine.start();
  running.push(engine);
  return {
    engine,
    store,
    statements,
    events,
    clock,
    typesFor: (paymentId) => events.filter((event) => event.payment.id === paymentId).map((event) => event.type),
  };
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(2);
  }
}

async function statusOf(harness: Harness, paymentId: string): Promise<string | undefined> {
  return (await harness.engine.getPayment(paymentId))?.status;
}

async function waitForStatus(harness: Harness, paymentId: string, status: string): Promise<void> {
  await waitFor(async () => (await statusOf(harness, paymentId)) === status);
}

async function sendCheque(
  harness: Harness,
  payment: PaymentView,
  coins: Uint8Array[],
  overrides: { amount?: string; id?: string } = {},
): Promise<boolean> {
  const record = await harness.store.get(payment.id);
  if (!record) throw new Error("payment missing from store");
  const statement = chequeStatement({
    id: overrides.id ?? payment.id,
    publicKeyHex: record.publicKeyHex,
    amount: overrides.amount ?? payment.amount,
    coins,
  });
  return harness.statements.deliver(topicHex(payment.id), [statement]);
}

describe("payment engine", () => {
  it("settles a paid payment, emitting events in lifecycle order", async () => {
    const chain = new FakeChain();
    const harness = await startEngine({ chain });
    harness.engine.onEvent(() => {
      throw new Error("listener failure must not break the engine");
    });
    const payment = await harness.engine.createPayment({ amount: "10", displayName: "Shop", reference: "order-1" });
    expect(payment).toMatchObject({ status: "pending", amount: "10.00", displayName: "Shop", reference: "order-1" });
    expect(payment.deeplink).toStartWith("polkadotapp://pay/cheque?");
    const coin = coinSecret(1);
    chain.fund(coin, 1000n);

    expect(await sendCheque(harness, payment, [coin])).toBe(true);
    await waitForStatus(harness, payment.id, "settled");

    expect(harness.typesFor(payment.id)).toEqual(["payment.received", "payment.settling", "payment.confirming", "payment.settled"]);
    expect(chain.transfers).toEqual(["coin-1"]);
    const settled = await harness.engine.getPayment(payment.id);
    expect(settled).toMatchObject({ paidAmount: "10.00", coinCount: 1, lastError: null });
    expect(settled?.completedAt).toBe(harness.clock.now);
    const stored = await harness.store.get(payment.id);
    expect(stored?.privateKeySealed).toBeNull();
    expect(harness.statements.handlers.has(topicHex(payment.id))).toBe(false);
    expect(harness.engine.capabilities()).toEqual({
      network: "test-network",
      settlementEnabled: true,
      maxAmount: "10000.00",
      minExpiresInSeconds: 60,
      maxExpiresInSeconds: 86_400,
    });
  });

  it("stops at received when no settlement chain is configured", async () => {
    const harness = await startEngine();
    const payment = await harness.engine.createPayment({ amount: "3.50" });
    await sendCheque(harness, payment, [coinSecret(2)]);
    await waitForStatus(harness, payment.id, "received");

    expect(harness.typesFor(payment.id)).toEqual(["payment.received"]);
    expect(harness.engine.capabilities().settlementEnabled).toBe(false);
  });

  it("ignores cheques with the wrong amount, the wrong id, another key, or garbage", async () => {
    const harness = await startEngine();
    const payment = await harness.engine.createPayment({ amount: "5" });
    const record = await harness.store.get(payment.id);
    const coins = [coinSecret(3)];
    const strangerKey = bytesToHex(generatePaymentKeypair().publicKey);
    harness.statements.deliver(topicHex(payment.id), [
      "0xdeadbeef",
      "not hex at all",
      chequeStatement({ id: payment.id, publicKeyHex: strangerKey, amount: "5.00", coins }),
      chequeStatement({ id: payment.id, publicKeyHex: record!.publicKeyHex, amount: "5.00", coins: [] }),
    ]);
    await sendCheque(harness, payment, coins, { amount: "4.99" });
    await sendCheque(harness, payment, coins, { id: "payOTHER" });
    expect(await statusOf(harness, payment.id)).toBe("pending");

    await sendCheque(harness, payment, coins);
    await waitForStatus(harness, payment.id, "received");
    expect(harness.events.map((event) => event.type)).toEqual(["payment.received"]);
    expect((await harness.engine.getPayment(payment.id))?.paidAmount).toBe("5.00");
  });

  it("expires a pending payment and still collects a cheque that arrives late", async () => {
    const chain = new FakeChain();
    const harness = await startEngine({ chain });
    const payment = await harness.engine.createPayment({ amount: "1", expiresInSeconds: 60 });
    harness.clock.now += 61_000;
    await waitForStatus(harness, payment.id, "expired");
    const coin = coinSecret(4);
    chain.fund(coin, 100n);

    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "settled");

    expect(harness.typesFor(payment.id)).toEqual([
      "payment.expired",
      "payment.received",
      "payment.settling",
      "payment.confirming",
      "payment.settled",
    ]);
  });

  it("stops listening and drops the key once the late window has passed", async () => {
    const harness = await startEngine();
    const payment = await harness.engine.createPayment({ amount: "1", expiresInSeconds: 60 });
    await harness.engine.cancelPayment(payment.id);
    harness.clock.now += 60_000 + 48 * HOUR_MS;
    await waitFor(() => !harness.statements.handlers.has(topicHex(payment.id)));

    expect((await harness.store.get(payment.id))?.privateKeySealed).toBeNull();
    expect(await sendCheque(harness, payment, [coinSecret(5)])).toBe(false);
    expect(harness.typesFor(payment.id)).toEqual(["payment.canceled"]);
  });

  it("fails an underpaid payment at once without transferring", async () => {
    const chain = new FakeChain();
    const harness = await startEngine({ chain });
    const payment = await harness.engine.createPayment({ amount: "10" });
    const coin = coinSecret(6);
    chain.fund(coin, 999n);
    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "failed");

    expect(chain.transfers).toEqual([]);
    expect((await harness.engine.getPayment(payment.id))?.lastError).toBe("Coins worth 9.99, payment needs 10.00");
    expect(harness.typesFor(payment.id)).toEqual(["payment.received", "payment.settling", "payment.failed"]);
  });

  it("forgets the payer's coin secrets when a payment fails, because the payer can spend those coins again", async () => {
    const chain = new FakeChain();
    const harness = await startEngine({ chain });
    const payment = await harness.engine.createPayment({ amount: "10" });
    const coin = coinSecret(13);
    chain.fund(coin, 999n);
    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "failed");

    expect((await harness.store.get(payment.id))?.coinSecretsSealed).toBeNull();
  });

  it("still emits payment.failed when releasing the unclaimed coins fails", async () => {
    const chain = new FakeChain();
    const inner = createMemoryStore();
    const store: PaymentStore = {
      ...inner,
      async releaseCoinsExcept() {
        throw new Error("disk full");
      },
    };
    const harness = await startEngine({ chain, store });
    const payment = await harness.engine.createPayment({ amount: "10" });
    const coin = coinSecret(14);
    chain.fund(coin, 999n);
    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "failed");

    await waitFor(() => harness.typesFor(payment.id).includes("payment.failed"));
    expect(harness.typesFor(payment.id)).toEqual(["payment.received", "payment.settling", "payment.failed"]);
  });

  it("fails at once when a coin has reached its maximum age", async () => {
    const chain = new FakeChain();
    const harness = await startEngine({ chain });
    const payment = await harness.engine.createPayment({ amount: "1" });
    const coin = coinSecret(7);
    chain.fund(coin, 100n, chain.coinMaximumAge);
    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "failed");

    expect(chain.transfers).toEqual([]);
    expect((await harness.engine.getPayment(payment.id))?.lastError).toContain("coins_too_old");
  });

  it("lets one coin back only one payment and releases the coins a failed payment never claimed", async () => {
    const chain = new FakeChain();
    const harness = await startEngine({ chain });
    const shared = coinSecret(8);
    const spare = coinSecret(9);
    chain.fund(shared, 100n);
    chain.fund(spare, 100n);

    const first = await harness.engine.createPayment({ amount: "1" });
    await sendCheque(harness, first, [shared]);
    await waitForStatus(harness, first.id, "settled");

    const second = await harness.engine.createPayment({ amount: "2" });
    await sendCheque(harness, second, [spare, shared]);
    await waitForStatus(harness, second.id, "failed");
    expect((await harness.engine.getPayment(second.id))?.lastError).toBe("Payment includes a coin already used for another payment");
    expect(chain.transfers).toEqual(["coin-8"]);

    const third = await harness.engine.createPayment({ amount: "1" });
    await sendCheque(harness, third, [spare]);
    await waitForStatus(harness, third.id, "settled");
    expect(chain.transfers).toEqual(["coin-8", "coin-9"]);
  });

  it("re-claims after a reorg reverts a claim, then settles", async () => {
    const chain = new FakeChain();
    chain.finality = "pending";
    const harness = await startEngine({ chain });
    const payment = await harness.engine.createPayment({ amount: "1" });
    const coin = coinSecret(10);
    chain.fund(coin, 100n);
    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "confirming");

    chain.coin(coin).revertNextFinality = true;
    await waitFor(() => chain.transfers.length === 2);
    chain.finality = "finalized";
    await waitForStatus(harness, payment.id, "settled");

    expect(harness.typesFor(payment.id)).toEqual([
      "payment.received",
      "payment.settling",
      "payment.confirming",
      "payment.settling",
      "payment.confirming",
      "payment.settled",
    ]);
  });

  it("retries a transient chain error and then settles", async () => {
    const chain = new FakeChain();
    chain.transferFailures.push(new Error("rpc unavailable"), new Error("rpc unavailable"));
    const harness = await startEngine({ chain, maxClaimAttempts: 5 });
    const payment = await harness.engine.createPayment({ amount: "1" });
    const coin = coinSecret(11);
    chain.fund(coin, 100n);
    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "settled");

    expect(chain.transfers).toEqual(["coin-11", "coin-11", "coin-11"]);
    expect(harness.typesFor(payment.id)).toEqual(["payment.received", "payment.settling", "payment.confirming", "payment.settled"]);
  });

  it("fails after maxClaimAttempts transient errors and releases the coins", async () => {
    const chain = new FakeChain();
    chain.alwaysFailTransfers = new Error("rpc unavailable");
    const harness = await startEngine({ chain, maxClaimAttempts: 3 });
    const payment = await harness.engine.createPayment({ amount: "1" });
    const coin = coinSecret(12);
    chain.fund(coin, 100n);
    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "failed");

    expect(chain.transfers).toHaveLength(3);
    expect(await harness.store.get(payment.id)).toMatchObject({ claimAttempts: 3, lastError: "rpc unavailable", coinSecretsSealed: null });
    expect(await harness.store.reserveCoins("another-payment", ["coin-12"])).toEqual({ heldByOtherPayments: [] });
  });

  it("returns the existing payment for a repeated idempotentId", async () => {
    const harness = await startEngine();
    const [first, concurrent] = await Promise.all([
      harness.engine.createPayment({ amount: "7", idempotentId: "order-42" }),
      harness.engine.createPayment({ amount: "7.00", idempotentId: "order-42" }),
    ]);
    const again = await harness.engine.createPayment({ amount: "7", idempotentId: "order-42" });
    const other = await harness.engine.createPayment({ amount: "7", idempotentId: "order-43" });

    expect(concurrent).toEqual(first);
    expect(again).toEqual(first);
    expect(other.id).not.toBe(first.id);
    expect(await harness.store.listOldestByStatus(["pending"], 10)).toHaveLength(2);
    await expect(harness.engine.createPayment({ amount: "8", idempotentId: "order-42" })).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
  });

  it("rejects invalid input with a typed error", async () => {
    const harness = await startEngine();
    await expect(harness.engine.createPayment({ amount: "0" })).rejects.toBeInstanceOf(PaymentInputError);
    await expect(harness.engine.createPayment({ amount: "1.234" })).rejects.toMatchObject({ code: "invalid_amount" });
    await expect(harness.engine.createPayment({ amount: "10000.01" })).rejects.toMatchObject({ code: "amount_too_large" });
    await expect(harness.engine.createPayment({ amount: "1", expiresInSeconds: 59 })).rejects.toMatchObject({ code: "invalid_expires_in" });
    await expect(harness.engine.createPayment({ amount: "1", idempotentId: "  " })).rejects.toMatchObject({ code: "invalid_idempotent_id" });
    expect(await harness.store.listOldestByStatus(["pending"], 10)).toEqual([]);
  });

  it("does not take a cheque for a pending payment that is overdue by more than the late window", async () => {
    const harness = await startEngine({ chain: new FakeChain() });
    const payment = await harness.engine.createPayment({ amount: "1", expiresInSeconds: 60 });
    const record = (await harness.store.get(payment.id))!;
    harness.clock.now += 60_000 + 48 * HOUR_MS + 1;
    const cheque = chequeStatement({ id: payment.id, publicKeyHex: record.publicKeyHex, amount: "1.00", coins: [coinSecret(15)] });

    // Delivered before the sweep has expired the payment.
    harness.statements.deliver(topicHex(payment.id), [cheque]);
    await waitFor(async () => (await statusOf(harness, payment.id)) === "expired");

    expect(harness.typesFor(payment.id)).toEqual(["payment.expired"]);
  });

  it("can be started again after a start that failed, and after a stop", async () => {
    const statements = new FakeStatements();
    let failures = 1;
    statements.start = () => {
      if (failures-- > 0) throw new Error("statement source unavailable");
    };
    const engine = createPaymentEngine({ network: "t", store: createMemoryStore(), statements, secrets: SECRETS, timings: FAST_TIMINGS });
    running.push(engine);

    await expect(engine.start()).rejects.toThrow("statement source unavailable");
    await engine.start();

    const payment = await engine.createPayment({ amount: "1" });
    expect(statements.handlers.has(topicHex(payment.id))).toBe(true);
    await engine.stop();
    await engine.start();
    await engine.stop();
  });

  it("keeps the topic and creation time of a payment whatever a transition returns", async () => {
    const store = createMemoryStore();
    const harness = await startEngine({ store });
    const payment = await harness.engine.createPayment({ amount: "1" });

    await transitionPayment(store, payment.id, (current) => ({ ...current, topicHex: "other", createdAt: 1, status: "expired" }));

    const stored = (await store.get(payment.id))!;
    expect(stored).toMatchObject({ status: "expired", topicHex: topicHex(payment.id), createdAt: payment.createdAt });
  });

  it("resumes a received and a confirming payment from the store after a restart", async () => {
    const store = createMemoryStore();
    const chain = new FakeChain();
    chain.finality = "pending";
    const receiveOnly = await startEngine({ store });
    const received = await receiveOnly.engine.createPayment({ amount: "1" });
    const receivedCoin = coinSecret(13);
    chain.fund(receivedCoin, 100n);
    await sendCheque(receiveOnly, received, [receivedCoin]);
    await waitForStatus(receiveOnly, received.id, "received");
    await receiveOnly.engine.stop();

    const settling = await startEngine({ store, chain });
    const confirming = await settling.engine.createPayment({ amount: "1" });
    const confirmingCoin = coinSecret(14);
    chain.fund(confirmingCoin, 100n);
    await sendCheque(settling, confirming, [confirmingCoin]);
    await waitForStatus(settling, confirming.id, "confirming");
    await waitForStatus(settling, received.id, "confirming");
    await settling.engine.stop();

    chain.finality = "finalized";
    const resumed = await startEngine({ store, chain });
    await waitForStatus(resumed, received.id, "settled");
    await waitForStatus(resumed, confirming.id, "settled");
    expect(resumed.typesFor(confirming.id)).toEqual(["payment.settled"]);
    expect(resumed.typesFor(received.id)).toEqual(["payment.settled"]);
    expect(settling.typesFor(received.id)).toEqual(["payment.settling", "payment.confirming"]);
    expect(chain.transfers).toEqual(["coin-13", "coin-14"]);
  });

  it("resubscribes pending payments on start", async () => {
    const store = createMemoryStore();
    const first = await startEngine({ store });
    const payment = await first.engine.createPayment({ amount: "1" });
    await first.engine.stop();

    const second = await startEngine({ store });
    await sendCheque(second, payment, [coinSecret(15)]);
    await waitForStatus(second, payment.id, "received");
  });

  it("never moves a settled payment again", async () => {
    const chain = new FakeChain();
    const harness = await startEngine({ chain });
    const payment = await harness.engine.createPayment({ amount: "1" });
    const coin = coinSecret(16);
    chain.fund(coin, 100n);
    await sendCheque(harness, payment, [coin]);
    await waitForStatus(harness, payment.id, "settled");
    const settled = await harness.store.get(payment.id);

    chain.coin(coin).revertNextFinality = true;
    const [txHash, hooks] = [...chain.includedHooks][0]!;
    await hooks?.onDropped?.(txHash, "reorged out");
    await expect(harness.engine.cancelPayment(payment.id)).rejects.toMatchObject({ code: "payment_not_cancelable" });
    expect(await sendCheque(harness, payment, [coin])).toBe(false);

    expect(await harness.store.get(payment.id)).toEqual(settled);
    expect(harness.typesFor(payment.id)).toEqual(["payment.received", "payment.settling", "payment.confirming", "payment.settled"]);
  });

  it("cancels only a pending payment and reports unknown ids as null", async () => {
    const harness = await startEngine();
    const payment = await harness.engine.createPayment({ amount: "1" });
    const canceled = await harness.engine.cancelPayment(payment.id);

    expect(canceled?.status).toBe("canceled");
    expect(canceled?.canceledAt).toBe(harness.clock.now);
    expect(await harness.engine.cancelPayment("payUNKNOWN")).toBeNull();
    expect(await harness.engine.getPayment("payUNKNOWN")).toBeNull();
    await expect(harness.engine.cancelPayment(payment.id)).rejects.toMatchObject({ code: "payment_not_cancelable" });
    expect(harness.typesFor(payment.id)).toEqual(["payment.canceled"]);
  });
});

describe("memory store coin reservations", () => {
  it("reserves all of a payment's coins or none", async () => {
    const store = createMemoryStore();
    await store.reserveCoins("first", ["a"]);

    expect(await store.reserveCoins("second", ["a", "b", "b"])).toEqual({ heldByOtherPayments: ["a"] });
    expect(await store.reserveCoins("third", ["b"])).toEqual({ heldByOtherPayments: [] });
  });
});

describe("memory store", () => {
  it("copies records in and out and enforces versions", async () => {
    const harness = await startEngine();
    const payment = await harness.engine.createPayment({ amount: "1", metadata: { nested: { value: 1 } } });
    const record = await harness.store.get(payment.id);
    record!.metadata.nested = "mutated by caller";
    expect((await harness.store.get(payment.id))?.metadata).toEqual({ nested: { value: 1 } });

    expect(await harness.store.replaceIfVersion({ ...record!, status: "expired" }, record!.version + 1)).toBe(false);
    expect(await harness.store.replaceIfVersion({ ...record!, status: "expired" }, record!.version)).toBe(true);
    expect(await harness.store.get(payment.id)).toMatchObject({ status: "expired", version: record!.version + 1 });
    await expect(harness.store.insert(record!)).rejects.toThrow();
  });
});

describe("secret box", () => {
  it("round-trips and rejects tampering or the wrong key", () => {
    const plain = new Uint8Array([1, 2, 3, 4]);
    const sealed = SECRETS.seal(plain);
    expect(SECRETS.seal(plain)).not.toBe(sealed);
    expect(SECRETS.open(sealed)).toEqual(plain);
    expect(() => createSecretBox(new Uint8Array(32).fill(1)).open(sealed)).toThrow();
    const tampered = atob(sealed);
    expect(() => SECRETS.open(btoa(tampered.slice(0, -1) + String.fromCharCode(tampered.charCodeAt(tampered.length - 1) ^ 1)))).toThrow();
    expect(() => createSecretBox(new Uint8Array(16))).toThrow();
  });
});
