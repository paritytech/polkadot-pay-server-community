// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { X25519_KEY_BYTES } from "./keys.ts";
export const PAYMENT_PROCESSOR_DEEPLINK_BASE = "polkadotapp://pay/cheque";
export const MAX_AMOUNT = 10000;

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/** The Polkadot App accepts only a raw 32-byte X25519 key (`requireX25519PublicKey`, App PR #973). */
function assertKeyShape(publicKey: Uint8Array): void {
  if (publicKey.length !== X25519_KEY_BYTES) {
    throw new Error(`key must be a raw ${X25519_KEY_BYTES}-byte X25519 public key (got ${publicKey.length})`);
  }
}

export function normalizeAmount(amount: string): string {
  const trimmed = amount.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    throw new Error(`invalid amount: ${JSON.stringify(amount)}`);
  }

  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`invalid amount: ${JSON.stringify(amount)}`);
  }
  if (value > MAX_AMOUNT) {
    throw new Error(`amount exceeds max ${MAX_AMOUNT}: ${amount}`);
  }

  return value.toFixed(2);
}

export interface PaymentProcessorDeeplinkParams {
  id: string;
  amount: string;
  publicKey: Uint8Array;
  name?: string;
}

export function buildPaymentProcessorDeeplink(params: PaymentProcessorDeeplinkParams): string {
  if (!params.id || !/^[a-zA-Z0-9]+$/.test(params.id)) {
    throw new Error(`payment id must be non-empty alphanumeric: ${JSON.stringify(params.id)}`);
  }

  assertKeyShape(params.publicKey);
  const search = new URLSearchParams({
    id: params.id,
    amount: normalizeAmount(params.amount),
    key: base64url(params.publicKey),
  });

  const name = params.name?.trim();
  if (name) {
    search.set("name", name);
  }

  return `${PAYMENT_PROCESSOR_DEEPLINK_BASE}?${search.toString()}`;
}
