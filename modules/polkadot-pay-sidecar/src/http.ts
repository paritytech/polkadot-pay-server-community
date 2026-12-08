// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { AmountError, parseAmount } from "@parity/polkadot-pay";
import {
  PaymentInputError,
  type CreatePaymentInput,
  type EngineLogger,
  type PaymentEngine,
  type PaymentView,
} from "@parity/polkadot-pay-engine";
import { toString as renderQrSvg } from "qrcode";
import { renderPayPage } from "./pay-page.js";
import { toPaymentJson } from "./payment-json.js";
import { renderSimulatorPage } from "./simulator-page.js";
import { SimulationError, type SimulationApi } from "./simulator.js";

export interface HttpHandlerOptions {
  engine: PaymentEngine;
  baseUrl: string;
  apiKey: string;
  /** Keys the payment id derived from an Idempotency-Key; keep it secret, and stable across restarts and API key rotations. */
  idempotencySecret: Uint8Array;
  chainState: () => string;
  shopName?: string;
  simulation?: SimulationApi;
  logger?: EngineLogger;
}

type ErrorType = "invalid_request_error" | "authentication_error" | "not_found_error" | "api_error";

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: ErrorType,
    readonly code: string,
    message: string,
    readonly param?: string,
  ) {
    super(message);
  }
}

const MAX_BODY_BYTES = 16_384;
// What Bun may buffer for a request at all; a body over MAX_BODY_BYTES is refused after this.
export const MAX_REQUEST_BODY_BYTES = 65_536;
const MAX_METADATA_BYTES = 4_096;
// The limits of the Polkadot Pay server API, which the sidecar stands in for.
const MAX_DISPLAY_NAME_LENGTH = 120;
const MAX_REFERENCE_LENGTH = 500;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function errorResponse(error: ApiError): Response {
  const body = { error: { type: error.type, code: error.code, message: error.message, ...(error.param ? { param: error.param } : {}) } };
  return jsonResponse(body, error.status);
}

function invalidRequest(code: string, message: string, param?: string): ApiError {
  return new ApiError(400, "invalid_request_error", code, message, param);
}

function notFound(code: string, message: string): ApiError {
  return new ApiError(404, "not_found_error", code, message);
}

function decodeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw notFound("payment_not_found", "No such payment.");
  }
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  const match = header === null ? null : /^Bearer (.+)$/i.exec(header);
  return match?.[1] ?? null;
}

function requireApiKey(request: Request, apiKey: string): void {
  const presented = bearerToken(request);
  if (presented === null || !timingSafeEqual(digest(presented), digest(apiKey))) {
    throw new ApiError(401, "authentication_error", "invalid_api_key", "Provide a valid API key as a Bearer token.");
  }
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw invalidRequest("body_too_large", "Request body is too large.");
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) throw invalidRequest("body_too_large", "Request body is too large.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidRequest("invalid_json", "Request body must be valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidRequest("invalid_json", "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function optionalText(body: Record<string, unknown>, field: string, maxLength: number): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidRequest(`invalid_${field}`, `${field} must be a string.`, field);
  const trimmed = value.trim();
  if (trimmed.length > maxLength) throw invalidRequest(`invalid_${field}`, `${field} must be at most ${maxLength} characters.`, field);
  return trimmed === "" ? undefined : trimmed;
}

function parseAmountField(body: Record<string, unknown>): string {
  const amount = body.amount;
  if (typeof amount !== "string") throw invalidRequest("invalid_amount", "amount must be a decimal string.", "amount");
  try {
    return parseAmount(amount.trim());
  } catch (error) {
    if (!(error instanceof AmountError)) throw error;
    const messages = {
      format: "Amount must be a decimal with up to two places.",
      zero: "Amount must be greater than zero.",
      too_large: "Amount is above the maximum for one payment.",
    } as const;
    throw invalidRequest(error.reason === "too_large" ? "amount_too_large" : "invalid_amount", messages[error.reason], "amount");
  }
}

function parseMetadata(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const metadata = body.metadata;
  if (metadata === undefined || metadata === null) return undefined;
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    throw invalidRequest("invalid_metadata", "metadata must be a JSON object.", "metadata");
  }
  if (Buffer.byteLength(JSON.stringify(metadata), "utf8") > MAX_METADATA_BYTES) {
    throw invalidRequest("metadata_too_large", "metadata must be 4KB or smaller.", "metadata");
  }
  return metadata as Record<string, unknown>;
}

function parseExpiresIn(body: Record<string, unknown>, engine: PaymentEngine): number | undefined {
  const value = body.expires_in;
  if (value === undefined || value === null) return undefined;
  const { minExpiresInSeconds, maxExpiresInSeconds } = engine.capabilities();
  if (!Number.isInteger(value) || (value as number) < minExpiresInSeconds || (value as number) > maxExpiresInSeconds) {
    throw invalidRequest(
      "invalid_expires_in",
      `expires_in must be an integer between ${minExpiresInSeconds} and ${maxExpiresInSeconds}.`,
      "expires_in",
    );
  }
  return value as number;
}

/**
 * The payment id is a function of this value, and the unauthenticated pay page and QR endpoints reveal the payment link
 * to anyone who knows the id. Keyed with a server secret so an id cannot be computed from a guessable key such as an order number.
 */
function parseIdempotentId(request: Request, secret: Uint8Array): string | undefined {
  const key = request.headers.get("idempotency-key");
  if (key === null) return undefined;
  if (key.trim() === "" || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw invalidRequest("invalid_idempotency_key", `Idempotency-Key must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`);
  }
  return createHmac("sha256", secret).update(key).digest("hex");
}

async function parseCreateInput(request: Request, engine: PaymentEngine, idempotencySecret: Uint8Array): Promise<CreatePaymentInput> {
  const body = await readJsonObject(request);
  if (body.currency !== undefined && body.currency !== "CASH") {
    throw invalidRequest("unsupported_currency", "Only CASH currency is supported.", "currency");
  }
  const input: CreatePaymentInput = { amount: parseAmountField(body) };
  const displayName = optionalText(body, "display_name", MAX_DISPLAY_NAME_LENGTH);
  const reference = optionalText(body, "reference", MAX_REFERENCE_LENGTH);
  const metadata = parseMetadata(body);
  const expiresInSeconds = parseExpiresIn(body, engine);
  const idempotentId = parseIdempotentId(request, idempotencySecret);
  if (displayName !== undefined) input.displayName = displayName;
  if (reference !== undefined) input.reference = reference;
  if (metadata !== undefined) input.metadata = metadata;
  if (expiresInSeconds !== undefined) input.expiresInSeconds = expiresInSeconds;
  if (idempotentId !== undefined) input.idempotentId = idempotentId;
  return input;
}

function withCrossOriginReads(path: string, simulationEnabled: boolean, response: Response): Response {
  if (path.startsWith("/public/") || (simulationEnabled && path.startsWith("/simulate/"))) {
    response.headers.set("access-control-allow-origin", "*");
  }
  return response;
}

function simulationPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: { "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "600" },
  });
}

export function createHttpHandler(options: HttpHandlerOptions): (request: Request) => Promise<Response> {
  const { engine, apiKey, idempotencySecret, chainState, simulation, logger } = options;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const shopName = options.shopName ?? "Polkadot Pay";
  const accountCreatedAt = new Date().toISOString();

  const paymentJson = (payment: PaymentView) => toPaymentJson(payment, baseUrl);

  async function requirePayment(id: string): Promise<PaymentView> {
    const payment = await engine.getPayment(id);
    if (payment === null) throw notFound("payment_not_found", "No such payment.");
    return payment;
  }

  async function createPayment(request: Request): Promise<Response> {
    const input = await parseCreateInput(request, engine, idempotencySecret);
    return jsonResponse(paymentJson(await engine.createPayment(input)), 201);
  }

  async function cancelPayment(id: string): Promise<Response> {
    const payment = await engine.cancelPayment(id);
    if (payment === null) throw notFound("payment_not_found", "No such payment.");
    return jsonResponse(paymentJson(payment));
  }

  function account(): Response {
    const capabilities = engine.capabilities();
    return jsonResponse({
      id: "sidecar",
      name: shopName,
      created_at: accountCreatedAt,
      server: {
        network: capabilities.network,
        settlement_enabled: capabilities.settlementEnabled,
        max_amount: capabilities.maxAmount,
        min_expires_in: capabilities.minExpiresInSeconds,
        max_expires_in: capabilities.maxExpiresInSeconds,
      },
    });
  }

  async function qrSvg(id: string): Promise<Response> {
    const payment = await requirePayment(id);
    const svg = await renderQrSvg(payment.deeplink, { type: "svg" });
    return new Response(svg, {
      headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
  }

  async function payPage(id: string): Promise<Response> {
    const payment = await requirePayment(id);
    const nonce = randomBytes(16).toString("base64");
    const html = renderPayPage({ payment, qrSvg: await renderQrSvg(payment.deeplink, { type: "svg" }), shopName, nonce });
    return new Response(html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'`,
        "x-content-type-options": "nosniff",
      },
    });
  }

  function simulatorApp(): Response {
    const nonce = randomBytes(16).toString("base64");
    return new Response(renderSimulatorPage(nonce), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'`,
        "x-content-type-options": "nosniff",
      },
    });
  }

  async function simulatorPay(request: Request, api: SimulationApi): Promise<Response> {
    const { deeplink } = await readJsonObject(request);
    if (typeof deeplink !== "string") throw invalidRequest("invalid_deeplink", "deeplink must be a string.", "deeplink");
    await api.pay(deeplink);
    return jsonResponse({ ok: true }, 202);
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "GET" && path === "/healthz") return jsonResponse({ ok: true, chain: chainState() });

    const publicMatch = /^\/public\/payments\/([^/]+)\/(qr\.svg|status)$/.exec(path);
    if (method === "GET" && publicMatch) {
      const [, id, resource] = publicMatch as unknown as [string, string, string];
      if (resource === "qr.svg") return qrSvg(decodeId(id));
      return jsonResponse({ status: (await requirePayment(decodeId(id))).status });
    }

    if (simulation !== undefined && path.startsWith("/simulate/")) {
      if (method === "OPTIONS") return simulationPreflight();
      if (method === "GET" && path === "/simulate/app") return simulatorApp();
      if (method === "GET" && path === "/simulate/pending") return jsonResponse({ payments: await simulation.listPending() });
      if (method === "POST" && path === "/simulate/pay") return simulatorPay(request, simulation);
    }

    const pageMatch = /^\/pay\/([^/]+)$/.exec(path);
    if (method === "GET" && pageMatch) return payPage(decodeId(pageMatch[1]!));

    if (path.startsWith("/v1/")) {
      requireApiKey(request, apiKey);
      if (method === "POST" && path === "/v1/payments") return createPayment(request);
      if (method === "GET" && path === "/v1/account") return account();
      const paymentMatch = /^\/v1\/payments\/([^/]+)(\/cancel)?$/.exec(path);
      if (paymentMatch) {
        const id = decodeId(paymentMatch[1]!);
        if (method === "GET" && !paymentMatch[2]) return jsonResponse(paymentJson(await requirePayment(id)));
        if (method === "POST" && paymentMatch[2]) return cancelPayment(id);
      }
    }

    throw notFound("route_not_found", `No route for ${method} ${path}.`);
  }

  async function respond(request: Request): Promise<Response> {
    try {
      return await route(request);
    } catch (error) {
      if (error instanceof ApiError) return errorResponse(error);
      if (error instanceof SimulationError) {
        const status = error.code === "payment_not_waiting" ? 409 : 400;
        return errorResponse(new ApiError(status, "invalid_request_error", error.code, error.message, "deeplink"));
      }
      if (error instanceof PaymentInputError) {
        const status = error.code === "idempotency_conflict" ? 409 : 400;
        return errorResponse(new ApiError(status, "invalid_request_error", error.code, error.message));
      }
      logger?.error({ event: "request failed", path: new URL(request.url).pathname, error: error instanceof Error ? error.message : String(error) });
      return errorResponse(new ApiError(500, "api_error", "internal_error", "Something went wrong."));
    }
  }

  return async (request) => withCrossOriginReads(new URL(request.url).pathname, simulation !== undefined, await respond(request));
}
