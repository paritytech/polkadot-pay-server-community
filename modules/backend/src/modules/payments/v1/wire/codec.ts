// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech

/**
 * VENDORED VERBATIM from the upstream payment-processor wire codec. Keep
 * byte-for-byte in sync — this is the shared wire contract, pinned to the
 * Android sender and the Python reference (the listener / cheque-QR scripts in
 * the upstream repo). This repo's copy lives at
 * `payment-processor-api/src/modules/payments/v1/wire/codec.ts`; do not "improve" it
 * locally without updating every peer.
 *
 * Coin secret keys are 64 bytes (`COIN_SECRET_BYTES`): the host's
 * `paymentTopUp(Coins)` only accepts 64-byte sr25519 secret keys (host-api
 * `Sr25519SecretKey = Bytes(64)`), matching the terminal-v1 reference. A
 * re-vendor MUST keep this 64 — never the legacy 32, which silently drops every
 * real cheque at decode and claims nothing.
 *
 * ─────────────────────────────────────────────────────────────────────
 * SCALE codecs for the Coinage POS receiver wire format.
 *
 * MIRRORS — byte-for-byte — the Android sender:
 *   - PaymentProcessorScale.kt:11-22  (PaymentProcessorPaymentDataV1)
 *   - PaymentProcessorScale.kt:29-35  (PaymentProcessorEncryptedPayloadV1)
 *
 * Binding rules:
 *   - `ByteArray` without annotation → `Vec<u8>` (compact length prefix + bytes).
 *   - `ByteArray` with `@FixedLength(N)` → exactly N raw bytes, no length prefix.
 *   - `String` → `Vec<u8>` over UTF-8.
 *   - `ULong` → `u64` little-endian.
 *   - `List<T>` → SCALE `Vec<T>`.
 *
 * Field order is the contract. Do not reorder.
 */
import { Bytes, Struct, Vector, str, u64 } from "scale-ts";

/**
 * Coin secret-key length on the wire: a 64-byte sr25519 secret key (32-byte
 * scalar ‖ 32-byte nonce). This is the only length the host can claim —
 * host-api `Sr25519SecretKey = Bytes(64)`, `PaymentTopUpSource.Coins =
 * Vector(Sr25519SecretKey)`. Mirrors terminal-v1's `COIN_SECRET_BYTES`.
 */
export const COIN_SECRET_BYTES = 64;

/** Statement-store envelope. Wire field order: encryptedData, ephemeralPublicKey. */
export interface PaymentProcessorEncryptedPayloadV1 {
  /** ChaCha20-Poly1305(nonce(12) ‖ ciphertext ‖ tag(16)) over SCALE(PaymentProcessorPaymentDataV1). */
  encryptedData: Uint8Array;
  /** Sender's ephemeral X25519 public key: raw 32-byte RFC 7748 u-coordinate, no prefix. */
  ephemeralPublicKey: Uint8Array;
}

/** Decrypted payment payload. Wire field order: amount, timestamp, coins, id. */
export interface PaymentProcessorPaymentDataV1 {
  /** Decimal string with "." separator and exactly two decimal places (HALF_UP). */
  amount: string;
  /** Sender wall-clock at submission time, in unix milliseconds. */
  timestamp: bigint;
  /**
   * Coin secret keys claimed by this payment. Each entry is a 64-byte sr25519
   * secret key (32-byte scalar ‖ 32-byte nonce) — see `COIN_SECRET_BYTES` and
   * host-api `Sr25519SecretKey = Bytes(64)`. Length-prefixed by the SCALE
   * Vec<u8> encoder; the 64-byte count is part of the contract regardless.
   */
  coins: Uint8Array[];
  /** Payment id (e.g. "<kassen-serial>/<txn>" or the raw deeplink `id`). */
  id: string;
}

/**
 * Raw X25519 public key length. Any 32-byte string is a valid key, so length is
 * the whole shape; legacy 33/65-byte P-256 encodings fail by construction.
 */
export const EPHEMERAL_KEY_BYTES = 32;

/**
 * SCALE codec for the envelope. The 32-byte ephemeral pubkey is fixed-length
 * (`@FixedLength(32)` on the sender); the encrypted blob is length-prefixed.
 */
export const PaymentProcessorEncryptedPayloadV1Codec = Struct({
  encryptedData: Bytes(),
  ephemeralPublicKey: Bytes(EPHEMERAL_KEY_BYTES),
});

/**
 * SCALE codec for the inner plaintext payload. `coins` is a `Vec<Vec<u8>>` —
 * each coin entry carries its own compact length prefix; every entry is a
 * 64-byte sr25519 secret key (`COIN_SECRET_BYTES`).
 */
export const PaymentProcessorPaymentDataV1Codec = Struct({
  amount: str,
  timestamp: u64,
  coins: Vector(Bytes()),
  id: str,
});

export const encodePaymentProcessorEncryptedPayloadV1 = (
  payload: PaymentProcessorEncryptedPayloadV1,
): Uint8Array => {
  assertEphemeralKeyShape(payload.ephemeralPublicKey);
  return PaymentProcessorEncryptedPayloadV1Codec.enc(payload);
};

export const decodePaymentProcessorEncryptedPayloadV1 = (
  bytes: Uint8Array,
): PaymentProcessorEncryptedPayloadV1 => {
  const decoded = PaymentProcessorEncryptedPayloadV1Codec.dec(bytes);
  assertEphemeralKeyShape(decoded.ephemeralPublicKey);
  return decoded;
};

export const encodePaymentProcessorPaymentDataV1 = (
  payload: PaymentProcessorPaymentDataV1,
): Uint8Array => {
  assertAmountShape(payload.amount);
  for (const coin of payload.coins) {
    if (coin.length !== COIN_SECRET_BYTES) {
      throw new CodecError(
        `coins[i] must be exactly ${COIN_SECRET_BYTES} bytes (got ${coin.length})`,
      );
    }
  }
  return PaymentProcessorPaymentDataV1Codec.enc(payload);
};

export const decodePaymentProcessorPaymentDataV1 = (
  bytes: Uint8Array,
): PaymentProcessorPaymentDataV1 => {
  const decoded = PaymentProcessorPaymentDataV1Codec.dec(bytes);
  assertAmountShape(decoded.amount);
  for (const [i, coin] of decoded.coins.entries()) {
    if (coin.length !== COIN_SECRET_BYTES) {
      throw new CodecError(
        `coins[${i}] must be exactly ${COIN_SECRET_BYTES} bytes (got ${coin.length})`,
      );
    }
  }
  return decoded;
};

/** Thrown when bytes do not match the wire contract. */
export class CodecError extends Error {
  override readonly name = "CodecError";
}

function assertEphemeralKeyShape(bytes: Uint8Array): void {
  if (bytes.length !== EPHEMERAL_KEY_BYTES) {
    throw new CodecError(
      `ephemeralPublicKey must be a raw ${EPHEMERAL_KEY_BYTES}-byte X25519 key (got ${bytes.length})`,
    );
  }
}

/**
 * Sender guarantees a "X.YY" decimal: a digit run, exactly one ".", and
 * exactly two trailing digits, with no scientific notation or sign.
 */
const AMOUNT_RE = /^\d+\.\d{2}$/;
function assertAmountShape(amount: string): void {
  if (!AMOUNT_RE.test(amount)) {
    throw new CodecError(
      `amount must match /^\\d+\\.\\d{2}$/ (got ${JSON.stringify(amount)})`,
    );
  }
}
