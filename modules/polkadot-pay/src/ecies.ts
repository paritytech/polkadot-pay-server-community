// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech

/**
 * The cheque's encryption, shared with the Polkadot App sender (one-time-use
 * `CommunicationEncryption`, X25519 since App PR #973):
 *
 *   shared_secret = X25519(merchantPriv, ephemeralPub)                // 32B, RFC 7748
 *   aead_key      = HKDF-SHA256(IKM=shared_secret, salt=∅, info=∅, L=32)
 *   plaintext     = ChaCha20-Poly1305-open(aead_key, nonce=blob[0..12], blob[12..])
 *
 * No AAD. A low-order ephemeral key (all-zero agreement output) is rejected.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";

import {
  decodePaymentProcessorEncryptedPayloadV1,
  decodePaymentProcessorPaymentDataV1,
  encodePaymentProcessorEncryptedPayloadV1,
  encodePaymentProcessorPaymentDataV1,
  type PaymentProcessorEncryptedPayloadV1,
  type PaymentProcessorPaymentDataV1,
} from "./codec.js";
import { X25519_KEY_BYTES } from "./keys.js";

export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
const AEAD_KEY_BYTES = 32;
const EMPTY = new Uint8Array(0);

/**
 * Derive the ChaCha20-Poly1305 key protecting an envelope from one side's
 * X25519 private key and the peer's raw 32-byte public key. Symmetric: the
 * sender derives the same key from its ephemeral private key and the merchant
 * public key.
 */
export function deriveAeadKey(privKey: Uint8Array, peerPub: Uint8Array): Uint8Array {
  if (privKey.length !== X25519_KEY_BYTES) {
    throw new EciesError(`privKey must be ${X25519_KEY_BYTES} bytes (got ${privKey.length})`);
  }
  if (peerPub.length !== X25519_KEY_BYTES) {
    throw new EciesError(`peer public key must be ${X25519_KEY_BYTES} bytes (got ${peerPub.length})`);
  }

  let sharedSecret: Uint8Array;
  try {
    // noble throws on low-order peer keys instead of returning the all-zero secret.
    sharedSecret = x25519.getSharedSecret(privKey, peerPub);
  } catch (cause) {
    throw new EciesError("X25519 agreement failed (low-order or malformed peer key)", { cause });
  }
  return hkdf(sha256, sharedSecret, EMPTY, EMPTY, AEAD_KEY_BYTES);
}

/** Open the nonce-prefixed ChaCha20-Poly1305 blob (`nonce(12) ‖ ciphertext ‖ tag(16)`). */
export function decryptAeadBlob(aeadKey: Uint8Array, blob: Uint8Array): Uint8Array {
  if (aeadKey.length !== AEAD_KEY_BYTES) {
    throw new EciesError(`aeadKey must be ${AEAD_KEY_BYTES} bytes (got ${aeadKey.length})`);
  }
  if (blob.length < NONCE_BYTES + TAG_BYTES) {
    throw new EciesError(
      `encryptedData too short (need ≥${NONCE_BYTES + TAG_BYTES}, got ${blob.length})`,
    );
  }
  try {
    return chacha20poly1305(aeadKey, blob.subarray(0, NONCE_BYTES)).decrypt(blob.subarray(NONCE_BYTES));
  } catch (cause) {
    throw new EciesError("ChaCha20-Poly1305 decryption failed (bad key, nonce, or tag)", { cause });
  }
}

/**
 * Merchant side, end to end: SCALE-decode the envelope, X25519 against the
 * payment's private key, ChaCha20-Poly1305 open, SCALE-decode the payload.
 */
export function decryptStatementData(
  merchantPrivKey: Uint8Array,
  envelopeBytes: Uint8Array,
): {
  envelope: PaymentProcessorEncryptedPayloadV1;
  payload: PaymentProcessorPaymentDataV1;
} {
  const envelope = decodePaymentProcessorEncryptedPayloadV1(envelopeBytes);
  const aeadKey = deriveAeadKey(merchantPrivKey, envelope.ephemeralPublicKey);
  const plaintext = decryptAeadBlob(aeadKey, envelope.encryptedData);
  const payload = decodePaymentProcessorPaymentDataV1(plaintext);
  return { envelope, payload };
}

export interface EncryptPaymentDataParams {
  /** The payment's raw 32-byte X25519 public key, from the link's `key=`. */
  merchantPublicKey: Uint8Array;
  payload: PaymentProcessorPaymentDataV1;
  /** Fresh per cheque unless pinned by a test vector. */
  ephemeralPrivateKey?: Uint8Array;
  /** Fresh per cheque unless pinned by a test vector. */
  nonce?: Uint8Array;
}

/**
 * Payer side: the statement `data` the App publishes for a cheque. Test payers
 * use it; a merchant never encrypts.
 */
export function encryptPaymentData(params: EncryptPaymentDataParams): Uint8Array {
  const ephemeralPrivateKey = params.ephemeralPrivateKey ?? x25519.utils.randomSecretKey();
  const nonce = params.nonce ?? randomBytes(NONCE_BYTES);
  if (nonce.length !== NONCE_BYTES) {
    throw new EciesError(`nonce must be ${NONCE_BYTES} bytes (got ${nonce.length})`);
  }
  const aeadKey = deriveAeadKey(ephemeralPrivateKey, params.merchantPublicKey);
  const plaintext = encodePaymentProcessorPaymentDataV1(params.payload);
  const sealed = chacha20poly1305(aeadKey, nonce).encrypt(plaintext);
  const encryptedData = new Uint8Array(NONCE_BYTES + sealed.length);
  encryptedData.set(nonce, 0);
  encryptedData.set(sealed, NONCE_BYTES);
  return encodePaymentProcessorEncryptedPayloadV1({
    encryptedData,
    ephemeralPublicKey: x25519.getPublicKey(ephemeralPrivateKey),
  });
}

export class EciesError extends Error {
  override readonly name = "EciesError";
}
