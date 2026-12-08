// SPDX-License-Identifier: GPL-3.0-or-later
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const CROCKFORD32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PAYMENT_ID_PREFIX = "pay";
const IDEMPOTENT_ID_DIGEST_CHARS = 26;

function encodeTime(nowMs: number): string {
  let value = BigInt(nowMs);
  let output = "";
  for (let index = 0; index < 10; index += 1) {
    output = CROCKFORD32[Number(value % 32n)] + output;
    value /= 32n;
  }
  return output;
}

function randomBase32(length: number): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(length));
  let output = "";
  for (const byte of bytes) output += CROCKFORD32[byte & 31];
  return output;
}

export function newPaymentId(nowMs: number): string {
  return `${PAYMENT_ID_PREFIX}${encodeTime(nowMs)}${randomBase32(16)}`;
}

export function idempotentPaymentId(idempotentId: string): string {
  const digest = bytesToHex(sha256(new TextEncoder().encode(`idempotent:${idempotentId}`)));
  return `${PAYMENT_ID_PREFIX}${digest.slice(0, IDEMPOTENT_ID_DIGEST_CHARS)}`;
}
