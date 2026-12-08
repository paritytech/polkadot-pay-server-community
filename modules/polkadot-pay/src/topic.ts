// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Shared with the Polkadot App payer; renaming it breaks topic agreement.
const TOPIC_PREFIX = new TextEncoder().encode("pay-w3s:");

/** Statement-store topic the App publishes a payment under: blake2b-256("pay-w3s:" ‖ id). */
export function deriveTopic(id: string): Uint8Array {
  const idBytes = new TextEncoder().encode(id);
  const input = new Uint8Array(TOPIC_PREFIX.length + idBytes.length);
  input.set(TOPIC_PREFIX, 0);
  input.set(idBytes, TOPIC_PREFIX.length);
  return blake2b(input, { dkLen: 32 });
}

/** {@link deriveTopic} as lowercase hex without a 0x prefix. */
export function topicHex(id: string): string {
  return bytesToHex(deriveTopic(id));
}
