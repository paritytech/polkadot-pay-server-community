// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { parseAmount } from "./amount.js";
import { X25519_KEY_BYTES } from "./keys.js";

/** The Polkadot App routes this host and path to its native cheque flow (Android PR #757). */
export const CHEQUE_DEEPLINK_BASE = "polkadotapp://pay/cheque";

const PAYMENT_ID = /^[a-zA-Z0-9]+$/;

export interface ChequeDeeplinkParams {
  /** Alphanumeric payment id; the App refuses anything else. */
  id: string;
  /** Decimal with at most two places, see {@link parseAmount}. */
  amount: string;
  /** Raw 32-byte X25519 public key of this payment. */
  publicKey: Uint8Array;
  /** Payee name the App shows to the payer. */
  name?: string;
}

/** `polkadotapp://pay/cheque?id=<id>&amount=<amount>&key=<base64url key>[&name=<name>]` */
export function buildChequeDeeplink(params: ChequeDeeplinkParams): string {
  if (!PAYMENT_ID.test(params.id)) {
    throw new Error(`payment id must be non-empty alphanumeric: ${JSON.stringify(params.id)}`);
  }
  if (params.publicKey.length !== X25519_KEY_BYTES) {
    throw new Error(`key must be a raw ${X25519_KEY_BYTES}-byte X25519 public key (got ${params.publicKey.length})`);
  }
  const search = new URLSearchParams({
    id: params.id,
    amount: parseAmount(params.amount),
    key: base64url(params.publicKey),
  });
  const name = params.name?.trim();
  if (name) search.set("name", name);
  return `${CHEQUE_DEEPLINK_BASE}?${search.toString()}`;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
