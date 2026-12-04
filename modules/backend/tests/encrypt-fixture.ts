// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * Test-only helper: mirrors the Polkadot App sender's encryption path
 * (X25519 → HKDF-SHA256 → ChaCha20-Poly1305, nonce-prefixed, no AAD) so tests
 * can produce envelopes from TS. Production receivers never encrypt.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

import {
  encodePaymentProcessorEncryptedPayloadV1,
  encodePaymentProcessorPaymentDataV1,
  type PaymentProcessorPaymentDataV1,
} from "../src/modules/payments/v1/wire/codec.ts";

const EMPTY = new Uint8Array(0);

export interface FixtureInputs {
  merchantPub: Uint8Array; // 32B raw X25519
  ephemeralPriv: Uint8Array; // 32B X25519 secret (deterministic for the vector)
  nonce: Uint8Array; // 12B ChaCha20-Poly1305 nonce (deterministic for the vector)
  payload: PaymentProcessorPaymentDataV1;
  /**
   * Negative tests only: override the encoded plaintext to forge out-of-contract
   * bytes the validating encoder would reject (e.g. a legacy 32-byte coin).
   */
  rawPlaintext?: Uint8Array;
}

export interface FixtureOutputs {
  ephemeralPub: Uint8Array; // 32B
  sharedSecret: Uint8Array; // 32B X25519 output
  aeadKey: Uint8Array; // 32B
  plaintext: Uint8Array; // SCALE(PaymentProcessorPaymentDataV1)
  ciphertextWithTag: Uint8Array; // AEAD output (no nonce prefix)
  encryptedData: Uint8Array; // nonce ‖ ciphertext ‖ tag
  envelopeBytes: Uint8Array; // SCALE(PaymentProcessorEncryptedPayloadV1)
}

export function buildFixture({ merchantPub, ephemeralPriv, nonce, payload, rawPlaintext }: FixtureInputs): FixtureOutputs {
  if (ephemeralPriv.length !== 32) {
    throw new Error(`ephemeralPriv must be 32 bytes (got ${ephemeralPriv.length})`);
  }
  if (nonce.length !== 12) {
    throw new Error(`nonce must be 12 bytes (got ${nonce.length})`);
  }

  const ephemeralPub = x25519.getPublicKey(ephemeralPriv);
  const sharedSecret = x25519.getSharedSecret(ephemeralPriv, merchantPub);
  const aeadKey = hkdf(sha256, sharedSecret, EMPTY, EMPTY, 32);

  const plaintext = rawPlaintext ?? encodePaymentProcessorPaymentDataV1(payload);
  const ciphertextWithTag = chacha20poly1305(aeadKey, nonce).encrypt(plaintext);
  const encryptedData = concat(nonce, ciphertextWithTag);
  const envelopeBytes = encodePaymentProcessorEncryptedPayloadV1({ encryptedData, ephemeralPublicKey: ephemeralPub });

  return { ephemeralPub, sharedSecret, aeadKey, plaintext, ciphertextWithTag, encryptedData, envelopeBytes };
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) throw new Error(`hex string must have even length: ${hex}`);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error(`invalid hex byte at ${i}: ${hex}`);
    out[i] = byte;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}
