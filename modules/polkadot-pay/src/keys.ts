// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { x25519 } from "@noble/curves/ed25519.js";

/** X25519 private keys, public keys and agreement outputs are all 32 bytes. */
export const X25519_KEY_BYTES = 32;

/**
 * Per-payment X25519 keypair. The raw 32-byte public key (RFC 7748
 * u-coordinate, no prefix) goes in the link's `key=`; the Polkadot App rejects
 * any other shape since App PR #973.
 */
export interface PaymentKeypair {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
}

export function generatePaymentKeypair(): PaymentKeypair {
  const { secretKey, publicKey } = x25519.keygen();
  return { privateKey: secretKey, publicKey };
}
