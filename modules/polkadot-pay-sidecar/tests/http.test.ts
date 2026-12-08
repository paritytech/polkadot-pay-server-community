// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { PaymentInputError, type CreatePaymentInput, type PaymentEngine, type PaymentView } from "@parity/polkadot-pay-engine";
import { createHttpHandler } from "../src/http.js";
import { sampleView } from "./support.js";

const API_KEY = "test-api-key";
const IDEMPOTENCY_SECRET = new TextEncoder().encode("test-idempotency-secret");
const BASE_URL = "https://pay.example.test";

class FakeEngine implements PaymentEngine {
  readonly payments = new Map<string, PaymentView>();
  readonly created: CreatePaymentInput[] = [];
  private counter = 0;

  async start() {}
  async stop() {}
  onEvent() {
    return () => {};
  }

  capabilities() {
    return {
      network: "test-net",
      settlementEnabled: false,
      maxAmount: "10000.00",
      minExpiresInSeconds: 60,
      maxExpiresInSeconds: 86_400,
    };
  }

  async createPayment(input: CreatePaymentInput) {
    this.created.push(input);
    const id = input.idempotentId ?? `generated${(this.counter += 1)}`;
    const existing = this.payments.get(id);
    if (existing && existing.amount !== input.amount) throw new PaymentInputError("idempotency_conflict", "different amount");
    if (existing) return existing;
    const payment = sampleView({
      id,
      amount: input.amount,
      displayName: input.displayName ?? null,
      reference: input.reference ?? null,
      metadata: input.metadata ?? {},
    });
    this.payments.set(id, payment);
    return payment;
  }

  async getPayment(id: string) {
    return this.payments.get(id) ?? null;
  }

  async cancelPayment(id: string) {
    const payment = this.payments.get(id);
    if (!payment) return null;
    if (payment.status !== "pending") throw new PaymentInputError("payment_not_cancelable", "Only pending payments can be canceled.");
    const canceled = { ...payment, status: "canceled" as const, canceledAt: 1_700_000_050_000 };
    this.payments.set(id, canceled);
    return canceled;
  }
}

describe("http handler", () => {
  let engine: FakeEngine;
  let handle: (request: Request) => Promise<Response>;

  const call = (path: string, init: RequestInit & { auth?: string | null } = {}) => {
    const { auth = API_KEY, headers, ...rest } = init;
    const merged = new Headers(headers);
    if (auth !== null) merged.set("authorization", `Bearer ${auth}`);
    return handle(new Request(`http://sidecar.test${path}`, { ...rest, headers: merged }));
  };

  const postPayment = (body: unknown, headers: Record<string, string> = {}) =>
    call("/v1/payments", { method: "POST", body: JSON.stringify(body), headers });

  beforeEach(() => {
    engine = new FakeEngine();
    handle = createHttpHandler({ engine, baseUrl: `${BASE_URL}/`, apiKey: API_KEY, idempotencySecret: IDEMPOTENCY_SECRET, chainState: () => "connected", shopName: "Corner Cafe" });
  });

  describe("authentication", () => {
    test("rejects a request without a key", async () => {
      const response = await call("/v1/account", { auth: null });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: { type: "authentication_error", code: "invalid_api_key", message: expect.any(String) },
      });
    });

    test("rejects a wrong key, including one that shares a prefix with the real key", async () => {
      expect((await call("/v1/account", { auth: "wrong" })).status).toBe(401);
      expect((await call("/v1/account", { auth: `${API_KEY}x` })).status).toBe(401);
      expect((await call("/v1/account", { auth: API_KEY.slice(0, -1) })).status).toBe(401);
    });

    test("rejects a non-bearer scheme", async () => {
      const response = await handle(
        new Request("http://sidecar.test/v1/account", { headers: { authorization: `Basic ${API_KEY}` } }),
      );
      expect(response.status).toBe(401);
    });

    test("accepts the right key", async () => {
      expect((await call("/v1/account")).status).toBe(200);
    });

    test("accepts the scheme name in any case", async () => {
      const response = await handle(new Request("http://sidecar.test/v1/account", { headers: { authorization: `bearer ${API_KEY}` } }));
      expect(response.status).toBe(200);
    });
  });

  describe("create", () => {
    test("returns 201 with the payment json", async () => {
      const response = await postPayment({ amount: "12.5", display_name: "Corner Cafe", reference: "order-1", metadata: { table: 4 } });

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({
        id: "generated1",
        object: "payment",
        status: "pending",
        amount: "12.50",
        currency: "CASH",
        reference: "order-1",
        metadata: { table: 4 },
        display_name: "Corner Cafe",
        payment_url: `${BASE_URL}/pay/generated1`,
        qr: { deeplink: sampleView().deeplink, svg: `${BASE_URL}/public/payments/generated1/qr.svg` },
        paid: null,
        last_error: null,
        created_at: "2023-11-14T22:13:20.000Z",
        expires_at: "2023-11-14T22:28:20.000Z",
        received_at: null,
        completed_at: null,
        canceled_at: null,
      });
      expect(engine.created[0]).toEqual({ amount: "12.50", displayName: "Corner Cafe", reference: "order-1", metadata: { table: 4 } });
    });

    test("passes expires_in to the engine in seconds", async () => {
      await postPayment({ amount: "1", expires_in: 120 });
      expect(engine.created[0]?.expiresInSeconds).toBe(120);
    });

    test("reports paid details once the payment carries them", async () => {
      engine.payments.set("paid1", sampleView({ id: "paid1", status: "settled", paidAmount: "12.50", coinCount: 3, completedAt: 1_700_000_100_000 }));
      const body = await (await call("/v1/payments/paid1")).json();
      expect(body.paid).toEqual({ amount: "12.50", coin_count: 3 });
      expect(body.completed_at).toBe("2023-11-14T22:15:00.000Z");
    });

    test("the same Idempotency-Key maps to the same payment id, keyed with a server secret so it cannot be computed from the key alone", async () => {
      const first = await (await postPayment({ amount: "5" }, { "idempotency-key": "order #77/retry" })).json();
      const second = await (await postPayment({ amount: "5" }, { "idempotency-key": "order #77/retry" })).json();
      const other = await (await postPayment({ amount: "5" }, { "idempotency-key": "order #78" })).json();

      expect(first.id).toBe(createHmac("sha256", IDEMPOTENCY_SECRET).update("order #77/retry").digest("hex"));
      expect(first.id).not.toBe(createHash("sha256").update("order #77/retry").digest("hex"));
      expect(first.id).toMatch(/^[a-zA-Z0-9]+$/);
      expect(second.id).toBe(first.id);
      expect(other.id).not.toBe(first.id);
    });

    test("a request body over 16 KB is refused before it is parsed", async () => {
      const response = await postPayment({ amount: "5", reference: "x".repeat(20_000) });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("body_too_large");
    });

    test("an Idempotency-Key reused with a different amount is a conflict", async () => {
      await postPayment({ amount: "5" }, { "idempotency-key": "k1" });
      const response = await postPayment({ amount: "6" }, { "idempotency-key": "k1" });
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("idempotency_conflict");
    });

    test.each([
      ["a non-decimal amount", { amount: "twelve" }, "invalid_amount"],
      ["three decimals", { amount: "1.005" }, "invalid_amount"],
      ["zero", { amount: "0" }, "invalid_amount"],
      ["a negative amount", { amount: "-1" }, "invalid_amount"],
      ["a numeric amount", { amount: 12 }, "invalid_amount"],
      ["a missing amount", {}, "invalid_amount"],
      ["an amount above the maximum", { amount: "10000.01" }, "amount_too_large"],
      ["another currency", { amount: "1", currency: "USD" }, "unsupported_currency"],
      ["expires_in below the minimum", { amount: "1", expires_in: 5 }, "invalid_expires_in"],
      ["a fractional expires_in", { amount: "1", expires_in: 90.5 }, "invalid_expires_in"],
      ["metadata that is not an object", { amount: "1", metadata: [1] }, "invalid_metadata"],
      ["metadata above 4KB", { amount: "1", metadata: { blob: "x".repeat(5000) } }, "metadata_too_large"],
      ["a non-string reference", { amount: "1", reference: 5 }, "invalid_reference"],
    ])("rejects %s with 400", async (_name, body, code) => {
      const response = await postPayment(body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatchObject({ type: "invalid_request_error", code });
      expect(engine.created).toHaveLength(0);
    });

    test("rejects a body that is not JSON", async () => {
      const response = await call("/v1/payments", { method: "POST", body: "{nope" });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("invalid_json");
    });
  });

  describe("read and cancel", () => {
    test("returns 404 for an unknown payment", async () => {
      const response = await call("/v1/payments/missing");
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: { type: "not_found_error", code: "payment_not_found", message: expect.any(String) },
      });
    });

    test("reads a created payment", async () => {
      const created = await (await postPayment({ amount: "3" })).json();
      const response = await call(`/v1/payments/${created.id}`);
      expect(response.status).toBe(200);
      expect((await response.json()).id).toBe(created.id);
    });

    test("cancels a pending payment", async () => {
      const created = await (await postPayment({ amount: "3" })).json();
      const response = await call(`/v1/payments/${created.id}/cancel`, { method: "POST" });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.status).toBe("canceled");
      expect(body.canceled_at).toBe("2023-11-14T22:14:10.000Z");
    });

    test("refuses to cancel a payment that is no longer pending", async () => {
      engine.payments.set("done1", sampleView({ id: "done1", status: "settled" }));
      const response = await call("/v1/payments/done1/cancel", { method: "POST" });
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("payment_not_cancelable");
    });

    test("cancel of an unknown payment is 404", async () => {
      expect((await call("/v1/payments/missing/cancel", { method: "POST" })).status).toBe(404);
    });
  });

  describe("account and health", () => {
    test("account reports the engine capabilities", async () => {
      const body = await (await call("/v1/account")).json();
      expect(body).toEqual({
        id: "sidecar",
        name: "Corner Cafe",
        created_at: expect.any(String),
        server: { network: "test-net", settlement_enabled: false, max_amount: "10000.00", min_expires_in: 60, max_expires_in: 86_400 },
      });
    });

    test("healthz needs no key and reports the chain state", async () => {
      const response = await call("/healthz", { auth: null });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, chain: "connected" });
    });
  });

  describe("public routes", () => {
    beforeEach(() => {
      engine.payments.set("pub1", sampleView({ id: "pub1", status: "confirming" }));
    });

    test("qr.svg is an SVG and needs no key", async () => {
      const response = await call("/public/payments/pub1/qr.svg", { auth: null });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("image/svg+xml");
      expect(await response.text()).toStartWith("<svg");
    });

    test("qr.svg of an unknown payment is 404", async () => {
      expect((await call("/public/payments/nope/qr.svg", { auth: null })).status).toBe(404);
    });

    test("status returns only the status", async () => {
      const response = await call("/public/payments/pub1/status", { auth: null });
      expect(await response.json()).toEqual({ status: "confirming" });
    });

    test("pay page shows amount, name, deeplink and a polling hook", async () => {
      const response = await call("/pay/pub1", { auth: null });
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(html).toContain("12.50 CASH");
      expect(html).toContain("Corner Cafe");
      expect(html).toContain("<svg");
      expect(html).toContain('data-status="confirming"');
      expect(html).toContain('data-status-url="../public/payments/pub1/status"');
      expect(html).toContain("polkadotapp://pay/cheque?id=abc123&amp;amount=12.50&amp;key=AAAA");
    });

    test("pay page escapes a display name containing a script tag", async () => {
      engine.payments.set("xss1", sampleView({ id: "xss1", displayName: `<script>alert("x")</script>` }));
      const html = await (await call("/pay/xss1", { auth: null })).text();
      expect(html).not.toContain(`<script>alert`);
      expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    });

    test("pay page of an unknown payment is 404", async () => {
      expect((await call("/pay/nope", { auth: null })).status).toBe(404);
    });

    test("pay page locks scripts to a per-response nonce", async () => {
      const response = await call("/pay/pub1", { auth: null });
      const policy = response.headers.get("content-security-policy")!;
      const nonce = /script-src 'nonce-([^']+)'/.exec(policy)![1]!;
      expect(await response.text()).toContain(`nonce="${nonce}"`);
    });
  });

  describe("routing", () => {
    test("unknown routes are 404 in the error shape", async () => {
      const response = await call("/nothing", { auth: null });
      expect(response.status).toBe(404);
      expect((await response.json()).error.type).toBe("not_found_error");
    });

    test("an engine failure becomes a 500 without leaking its message", async () => {
      engine.createPayment = async () => {
        throw new Error("database exploded");
      };
      const response = await postPayment({ amount: "1" });
      expect(response.status).toBe(500);
      expect(JSON.stringify(await response.json())).not.toContain("exploded");
    });
  });
});
