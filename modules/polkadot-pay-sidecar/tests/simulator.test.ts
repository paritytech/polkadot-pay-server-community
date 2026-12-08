// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, test } from "bun:test";
import { createPaymentEngine, createSecretBox, type PaymentEngine, type PaymentEvent, type PaymentView } from "@parity/polkadot-pay-engine";
import { createMemoryStore } from "@parity/polkadot-pay-engine/memory";
import { createHttpHandler } from "../src/http.js";
import { createSimulatedNetwork, createSimulationApi, type SimulatedNetwork } from "../src/simulator.js";

const API_KEY = "test-api-key";
const BASE_URL = "http://sidecar.test";
const SECRETS = createSecretBox(new Uint8Array(32).fill(7));
const FAST_TIMINGS = { sweepIntervalMs: 10, settlementPollMs: 10, finalityPollMs: 10, claimRetryBaseMs: 5, coinDetectWindowMs: 20, coinDetectPollMs: 5 };
const WAITING_DEEPLINK = "polkadotapp://pay/cheque?id=abc123&amount=4.50&key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const running: PaymentEngine[] = [];

afterEach(async () => {
  for (const engine of running.splice(0)) await engine.stop();
});

async function waitFor<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs}ms; last value ${JSON.stringify(value)}`);
    await Bun.sleep(5);
  }
}

async function startSimulation(options: { simulate?: boolean } = {}) {
  const simulated = createSimulatedNetwork({ includeAfterMs: 20, finalizeAfterMs: 40 });
  const store = createMemoryStore();
  const engine = createPaymentEngine({
    network: "simulated",
    store,
    statements: simulated.statements,
    secrets: SECRETS,
    chain: simulated.chain,
    timings: FAST_TIMINGS,
  });
  const events: PaymentEvent[] = [];
  engine.onEvent((event) => {
    events.push(event);
  });
  await engine.start();
  running.push(engine);
  const handle = createHttpHandler({
    engine,
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    idempotencySecret: new Uint8Array(32).fill(5),
    chainState: simulated.statements.connectionState,
    simulation: options.simulate === false ? undefined : createSimulationApi(simulated, store),
  });
  const call = (path: string, init: RequestInit = {}) => handle(new Request(`${BASE_URL}${path}`, init));
  return { simulated, engine, events, call };
}

const typesFor = (events: PaymentEvent[], id: string) => events.filter((event) => event.payment.id === id).map((event) => event.type);

describe("simulated network with the real engine", () => {
  test("a created payment settles after pay, announcing every step in order", async () => {
    const { simulated, engine, events } = await startSimulation();
    const payment = await engine.createPayment({ amount: "4.50", displayName: "Demo Coffee" });
    expect(payment.status).toBe("pending");

    await simulated.pay(payment.deeplink);

    const settled = await waitFor(() => engine.getPayment(payment.id), (view) => view?.status === "settled");
    expect(typesFor(events, payment.id)).toEqual(["payment.received", "payment.settling", "payment.confirming", "payment.settled"]);
    expect(settled).toMatchObject({ paidAmount: "4.50", coinCount: 4 });
  });

  test("confirming lasts until the simulated finality delay has passed", async () => {
    const { simulated, engine } = await startSimulation();
    const payment = await engine.createPayment({ amount: "0.05" });

    await simulated.pay(payment.deeplink);

    await waitFor(() => engine.getPayment(payment.id), (view) => view?.status === "confirming");
    expect((await engine.getPayment(payment.id))?.status).toBe("confirming");
    await waitFor(() => engine.getPayment(payment.id), (view) => view?.status === "settled");
  });

  test("pay rejects links that are not payment links", async () => {
    const { simulated } = await startSimulation();

    for (const garbage of ["", "not a link", "https://example.test/pay", "polkadotapp://pay/cheque", "polkadotapp://pay/cheque?id=a&amount=1.00&key=short"]) {
      await expect(simulated.pay(garbage)).rejects.toMatchObject({ code: "invalid_deeplink" });
    }
  });

  test("pay rejects a well-formed link that no payment is waiting for", async () => {
    const { simulated } = await startSimulation();

    await expect(simulated.pay(WAITING_DEEPLINK)).rejects.toMatchObject({ code: "payment_not_waiting" });
  });

  test("a payment cannot be paid twice", async () => {
    const { simulated, engine } = await startSimulation();
    const payment = await engine.createPayment({ amount: "1.00" });
    await simulated.pay(payment.deeplink);
    await waitFor(() => engine.getPayment(payment.id), (view) => view?.status !== "pending");

    await expect(simulated.pay(payment.deeplink)).rejects.toMatchObject({ code: "payment_not_waiting" });
  });
});

describe("simulated chain", () => {
  async function paidNetwork(amount: string): Promise<{ simulated: SimulatedNetwork; secrets: Uint8Array[] }> {
    const { simulated, engine } = await startSimulation();
    const payment = await engine.createPayment({ amount });
    await simulated.pay(payment.deeplink);
    const secrets: Uint8Array[] = [];
    const original = simulated.chain.readCoins.bind(simulated.chain);
    simulated.chain.readCoins = async (coins, at) => {
      secrets.splice(0, secrets.length, ...coins);
      return original(coins, at);
    };
    await waitFor(() => engine.getPayment(payment.id), (view) => view?.status === "settled");
    return { simulated, secrets };
  }

  test("coin values add up to the amount and addresses are stable per secret", async () => {
    const { simulated, secrets } = await paidNetwork("12.34");

    expect(secrets.length).toBeGreaterThan(1);
    expect(new Set(secrets.map((secret) => simulated.chain.coinAddress(secret))).size).toBe(secrets.length);
    expect(simulated.chain.coinAddress(secrets[0]!)).toBe(simulated.chain.coinAddress(secrets[0]!.slice()));
    const snapshot = await simulated.chain.readCoins(secrets, "finalized");
    expect(snapshot.decimals).toBe(6);
    const planks = snapshot.coins.reduce((sum, coin) => sum + (coin.disposition === "purse" ? coin.planks! : 0n), 0n);
    expect(planks).toBe(12_340_000n);
    expect(await simulated.chain.coinPresent(secrets[0]!)).toBe(false);
  });
});

describe("simulation routes", () => {
  test("are not served when simulation is off", async () => {
    const { call } = await startSimulation({ simulate: false });

    for (const [path, method] of [["/simulate/app", "GET"], ["/simulate/pending", "GET"], ["/simulate/pay", "POST"]] as const) {
      const response = await call(path, { method, body: method === "POST" ? JSON.stringify({ deeplink: WAITING_DEEPLINK }) : undefined });
      expect(response.status).toBe(404);
    }
  });

  test("pending lists unpaid payments newest first and pay settles one", async () => {
    const { call, engine } = await startSimulation();
    const older = await engine.createPayment({ amount: "1.00", displayName: "Demo Coffee" });
    await Bun.sleep(2);
    const newer = await engine.createPayment({ amount: "4.50", displayName: "Demo Coffee" });

    const pending = (await (await call("/simulate/pending")).json()) as { payments: { id: string; amount: string; display_name: string; deeplink: string }[] };
    expect(pending.payments.map((payment) => payment.id)).toEqual([newer.id, older.id]);
    expect(pending.payments[0]).toEqual({ id: newer.id, amount: "4.50", display_name: "Demo Coffee", deeplink: newer.deeplink });

    const paid = await call("/simulate/pay", { method: "POST", body: JSON.stringify({ deeplink: newer.deeplink }) });
    expect(paid.status).toBe(202);
    expect(await paid.json()).toEqual({ ok: true });
    await waitFor(() => engine.getPayment(newer.id), (view) => view?.status === "settled");
    const after = (await (await call("/simulate/pending")).json()) as { payments: { id: string }[] };
    expect(after.payments.map((payment) => payment.id)).toEqual([older.id]);
  });

  test("pay answers a bad link with a 400 and a link nobody waits for with a 409", async () => {
    const { call } = await startSimulation();
    const post = (deeplink: unknown) => call("/simulate/pay", { method: "POST", body: JSON.stringify({ deeplink }) });

    const bad = await post("nonsense");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: "invalid_deeplink" } });
    expect((await post(WAITING_DEEPLINK)).status).toBe(409);
    expect((await post(42)).status).toBe(400);
  });

  test("allow cross-origin reads and answer preflight", async () => {
    const { call, engine } = await startSimulation();
    const payment = await engine.createPayment({ amount: "1.00" });

    expect((await call("/simulate/pending")).headers.get("access-control-allow-origin")).toBe("*");
    expect((await call("/simulate/app")).headers.get("access-control-allow-origin")).toBe("*");
    expect((await call(`/public/payments/${payment.id}/status`)).headers.get("access-control-allow-origin")).toBe("*");
    expect((await call(`/public/payments/${payment.id}/qr.svg`)).headers.get("access-control-allow-origin")).toBe("*");
    const preflight = await call("/simulate/pay", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect((await call("/healthz")).headers.get("access-control-allow-origin")).toBeNull();
  });

  test("answers no cross-origin headers under /simulate when simulation is off", async () => {
    const { call } = await startSimulation({ simulate: false });

    const response = await call("/simulate/pending");
    expect(response.status).toBe(404);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect((await call("/simulate/pay", { method: "OPTIONS" })).status).toBe(404);
  });

  test("pages and the QR code can be embedded in an iframe", async () => {
    const { call, engine } = await startSimulation();
    const payment = await engine.createPayment({ amount: "1.00" });

    for (const path of ["/simulate/app", `/pay/${payment.id}`, `/public/payments/${payment.id}/qr.svg`]) {
      const response = await call(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-frame-options")).toBeNull();
      expect(response.headers.get("content-security-policy") ?? "").not.toContain("frame-ancestors");
    }
  });
});

interface FakeElement {
  hidden: boolean;
  disabled: boolean;
  textContent: string;
  click(): Promise<void>;
  addEventListener(event: string, listener: () => unknown): void;
}

function fakeElement(): FakeElement {
  const listeners: (() => unknown)[] = [];
  const target: FakeElement = {
    hidden: false,
    disabled: false,
    textContent: "",
    async click() {
      for (const listener of listeners) await listener();
    },
    addEventListener(_event, listener) {
      listeners.push(listener);
    },
  };
  return new Proxy(target, {
    set(element, property, value) {
      if (property === "innerHTML" || property === "outerHTML") throw new Error(`markup assigned to ${String(property)}`);
      Reflect.set(element, property, value);
      return true;
    },
  });
}

describe("simulator app page", () => {
  test("shows a display name containing markup as text, never as markup", async () => {
    const { call, engine } = await startSimulation();
    const hostile = "<script>alert(1)</script>";
    await engine.createPayment({ amount: "4.50", displayName: hostile });

    const html = await (await call("/simulate/app")).text();
    expect(html).not.toContain(hostile);
    expect(html).toContain("Polkadot App (simulated)");
    for (const id of ["scan-button", "pay-button", "done-button"]) expect(html).toContain(`id="${id}"`);

    const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(html)?.[1];
    expect(script).toBeDefined();
    const elements = new Map<string, FakeElement>();
    const document = {
      getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, fakeElement());
        return elements.get(id)!;
      },
    };
    const requests: string[] = [];
    const fetchStub = async (url: string, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${url}`);
      const response = await call(`/simulate/${url}`, init);
      return { ok: response.ok, json: () => response.json() };
    };
    new Function("document", "fetch", script!)(document, fetchStub);

    await document.getElementById("scan-button").click();
    expect(document.getElementById("sheet").hidden).toBe(false);
    expect(document.getElementById("idle").hidden).toBe(true);
    expect(document.getElementById("sheet-text").textContent).toBe(`Pay 4.50 CASH to ${hostile}`);

    await document.getElementById("pay-button").click();
    expect(document.getElementById("sent").hidden).toBe(false);
    expect(requests).toEqual(["GET pending", "POST pay"]);

    await document.getElementById("done-button").click();
    expect(document.getElementById("idle").hidden).toBe(false);
  });

  test("says there is nothing to scan when no payment is pending", async () => {
    const { call } = await startSimulation();
    const html = await (await call("/simulate/app")).text();
    const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(html)![1]!;
    const elements = new Map<string, FakeElement>();
    const document = {
      getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, fakeElement());
        return elements.get(id)!;
      },
    };
    new Function("document", "fetch", script)(document, async (url: string) => {
      const response = await call(`/simulate/${url}`);
      return { ok: response.ok, json: () => response.json() };
    });

    await document.getElementById("scan-button").click();

    expect(document.getElementById("message").textContent).toBe("No payment to scan");
    expect(document.getElementById("sheet").hidden).toBe(true);
  });
});
