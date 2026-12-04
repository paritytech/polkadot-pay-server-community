// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * SCALE codec edge cases for the payment-processor wire contract. Pins the
 * encode/decode invariants the wire format depends on.
 */
import { describe, expect, it } from "bun:test";

import {
  CodecError,
  decodePaymentProcessorEncryptedPayloadV1,
  decodePaymentProcessorPaymentDataV1,
  encodePaymentProcessorEncryptedPayloadV1,
  encodePaymentProcessorPaymentDataV1,
  type PaymentProcessorPaymentDataV1,
} from "../src/modules/payments/v1/wire/codec.ts";

function coin(fill: number): Uint8Array {
  return new Uint8Array(64).fill(fill);
}

describe("PaymentProcessorPaymentDataV1 codec", () => {
  it("round-trips a typical multi-coin payment", () => {
    const payload: PaymentProcessorPaymentDataV1 = {
      amount: "5.00",
      timestamp: 1_700_000_000_000n,
      coins: [coin(1), coin(2), coin(3), coin(4)],
      id: "SN-1/TX-9",
    };
    const decoded = decodePaymentProcessorPaymentDataV1(encodePaymentProcessorPaymentDataV1(payload));
    expect(decoded.amount).toBe(payload.amount);
    expect(decoded.timestamp).toBe(payload.timestamp);
    expect(decoded.id).toBe(payload.id);
    expect(decoded.coins.length).toBe(4);
    for (const [i, c] of decoded.coins.entries()) {
      expect(c.length).toBe(64);
      expect([...c].every((b) => b === i + 1)).toBe(true);
    }
  });

  it("round-trips an empty coin list (defensive: zero-amount edge)", () => {
    const payload: PaymentProcessorPaymentDataV1 = { amount: "0.00", timestamp: 0n, coins: [], id: "empty" };
    const decoded = decodePaymentProcessorPaymentDataV1(encodePaymentProcessorPaymentDataV1(payload));
    expect(decoded.coins).toEqual([]);
    expect(decoded.amount).toBe("0.00");
  });

  it("preserves a large u64 timestamp without precision loss", () => {
    const payload: PaymentProcessorPaymentDataV1 = {
      amount: "163.83",
      timestamp: 18_446_744_073_709_551_615n,
      coins: [coin(0xff)],
      id: "x",
    };
    const decoded = decodePaymentProcessorPaymentDataV1(encodePaymentProcessorPaymentDataV1(payload));
    expect(decoded.timestamp).toBe(18_446_744_073_709_551_615n);
  });

  it("rejects an amount that is not canonical X.YY on encode", () => {
    for (const bad of ["12.3", "12.345", "12", "12,34", "1e2.00", ".50", "-1.00"]) {
      expect(() =>
        encodePaymentProcessorPaymentDataV1({ amount: bad, timestamp: 1n, coins: [coin(1)], id: "x" }),
      ).toThrow(CodecError);
    }
  });

  it("rejects a non-64-byte coin (legacy 32-byte and others) on encode", () => {
    for (const len of [31, 32, 63, 65]) {
      expect(() =>
        encodePaymentProcessorPaymentDataV1({ amount: "1.00", timestamp: 1n, coins: [new Uint8Array(len)], id: "x" }),
      ).toThrow(CodecError);
    }
  });

  it("rejects decoded bytes whose coin entry is a legacy 32-byte key", () => {
    const bytes = new Uint8Array([
      0x10,
      ...new TextEncoder().encode("1.00"),
      0, 0, 0, 0, 0, 0, 0, 0,
      0x04, // vec len 1
      0x80, // compact(32)
      ...new Array(32).fill(0),
      0x04,
      ...new TextEncoder().encode("x"),
    ]);
    expect(() => decodePaymentProcessorPaymentDataV1(bytes)).toThrow(CodecError);
  });
});

describe("PaymentProcessorEncryptedPayloadV1 codec", () => {
  it("round-trips an envelope and pins the 32-byte fixed pubkey without a length prefix", () => {
    const ephemeral = new Uint8Array(32).fill(0x07);
    const env = { encryptedData: new Uint8Array([1, 2, 3, 4, 5]), ephemeralPublicKey: ephemeral };
    const bytes = encodePaymentProcessorEncryptedPayloadV1(env);
    expect(bytes.length).toBe(1 + 5 + 32);
    const decoded = decodePaymentProcessorEncryptedPayloadV1(bytes);
    expect([...decoded.encryptedData]).toEqual([1, 2, 3, 4, 5]);
    expect([...decoded.ephemeralPublicKey]).toEqual([...ephemeral]);
  });

  it("rejects the legacy 65-byte P-256 ephemeral key on encode", () => {
    const legacy = new Uint8Array(65);
    legacy[0] = 0x04;
    expect(() =>
      encodePaymentProcessorEncryptedPayloadV1({ encryptedData: new Uint8Array([1]), ephemeralPublicKey: legacy }),
    ).toThrow(CodecError);
  });

  it("rejects an envelope too short to hold the 32-byte key on decode", () => {
    const bytes = new Uint8Array([0x04, 0xaa, ...new Uint8Array(31)]);
    expect(() => decodePaymentProcessorEncryptedPayloadV1(bytes)).toThrow();
  });
});
