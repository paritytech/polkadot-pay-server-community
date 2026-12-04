// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * Golden-vector round-trip — proves the wire modules decode byte-for-byte what
 * the Polkadot App sender encodes (X25519 → HKDF-SHA256 → ChaCha20-Poly1305)
 * and reproduce the committed wire bytes. The agreement step is pinned to
 * RFC 7748 §6.1 and the AEAD framing to RFC 8439 §2.8.2. Any drift flips these.
 */
import { describe, expect, it } from "bun:test";

import { generatePaymentKeypair } from "../src/modules/payments/v1/keys.ts";
import { decodePaymentProcessorEncryptedPayloadV1 } from "../src/modules/payments/v1/wire/codec.ts";
import {
  decryptAeadBlob,
  decryptStatementData,
  deriveAeadKey,
  EciesError,
} from "../src/modules/payments/v1/wire/ecies.ts";
import { bytesToHex, buildFixture, hexToBytes } from "./encrypt-fixture.ts";
import golden from "./fixtures/golden-vector.json" with { type: "json" };

const merchantPriv = hexToBytes(golden.inputs.merchantPrivKey);
const merchantPub = hexToBytes(golden.inputs.merchantPubKey);
const ephemeralPriv = hexToBytes(golden.inputs.ephemeralPrivKey);
const nonce = hexToBytes(golden.inputs.nonce);

const expectedPayload = {
  amount: golden.payload.amount,
  timestamp: BigInt(golden.payload.timestampMs),
  coins: golden.payload.coins.map(hexToBytes),
  id: golden.payload.id,
};

describe("golden vector — encode/encrypt parity (TS reproduces the sender wire)", () => {
  const built = buildFixture({ merchantPub, ephemeralPriv, nonce, payload: expectedPayload });

  it("agrees on the RFC 7748 §6.1 shared secret", () => {
    expect(bytesToHex(built.sharedSecret)).toBe("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");
    expect(golden.intermediate.sharedSecret).toBe(bytesToHex(built.sharedSecret));
  });

  it("derives the committed AEAD key (HKDF-SHA256 over the X25519 output)", () => {
    expect(bytesToHex(built.aeadKey)).toBe(golden.intermediate.aeadKey);
  });

  it("produces the committed SCALE plaintext", () => {
    expect(bytesToHex(built.plaintext)).toBe(golden.wire.plaintextScale);
  });

  it("produces the committed ciphertext+tag", () => {
    expect(bytesToHex(built.ciphertextWithTag)).toBe(golden.wire.ciphertextWithTag);
  });

  it("produces the committed nonce-prefixed encrypted blob", () => {
    expect(bytesToHex(built.encryptedData)).toBe(golden.wire.encryptedData);
  });

  it("produces the committed SCALE envelope (the statement `data`) ending in the bare 32-byte key", () => {
    expect(bytesToHex(built.envelopeBytes)).toBe(golden.wire.envelopeBytes);
    expect(bytesToHex(built.envelopeBytes.subarray(built.envelopeBytes.length - 32))).toBe(golden.wire.ephemeralPubKey);
  });
});

describe("golden vector — decode/decrypt parity (live receiver path)", () => {
  const envelopeBytes = hexToBytes(golden.wire.envelopeBytes);

  it("decrypts the committed envelope to the pinned payload", () => {
    const { envelope, payload } = decryptStatementData(merchantPriv, envelopeBytes);
    expect(bytesToHex(envelope.ephemeralPublicKey)).toBe(golden.wire.ephemeralPubKey);
    expect(payload.amount).toBe(expectedPayload.amount);
    expect(payload.timestamp).toBe(expectedPayload.timestamp);
    expect(payload.id).toBe(expectedPayload.id);
    expect(payload.coins.map(bytesToHex)).toEqual(expectedPayload.coins.map(bytesToHex));
  });

  it("derives the same AEAD key on both sides of the agreement", () => {
    const envelope = decodePaymentProcessorEncryptedPayloadV1(envelopeBytes);
    expect(bytesToHex(deriveAeadKey(merchantPriv, envelope.ephemeralPublicKey))).toBe(golden.intermediate.aeadKey);
    expect(bytesToHex(deriveAeadKey(ephemeralPriv, merchantPub))).toBe(golden.intermediate.aeadKey);
  });
});

describe("ChaCha20-Poly1305 framing (RFC 8439 §2.8.2 vector, no AAD)", () => {
  // Same vector the Android `ChaCha20Poly1305Test` pins; the tag is the no-AAD tag.
  const key = hexToBytes("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
  const blob = hexToBytes(
    "070000004041424344454647" +
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
      "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
      "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
      "3ff4def08e4b7a9de576d26586cec64b6116" +
      "6a23a4681fd59456aea1d29f82477216",
  );

  it("opens the RFC vector", () => {
    expect(new TextDecoder().decode(decryptAeadBlob(key, blob))).toBe(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
  });
});

describe("ECIES negative paths (must fail closed, never silently)", () => {
  const envelopeBytes = hexToBytes(golden.wire.envelopeBytes);

  it("rejects decryption under a different merchant key (tag fails)", () => {
    expect(() => decryptStatementData(generatePaymentKeypair().privateKey, envelopeBytes)).toThrow(EciesError);
  });

  it("rejects a tampered ciphertext byte (authenticity)", () => {
    const tampered = envelopeBytes.slice();
    tampered[40] = (tampered[40] ?? 0) ^ 0x01;
    expect(() => decryptStatementData(merchantPriv, tampered)).toThrow(EciesError);
  });

  it("rejects a too-short encrypted blob", () => {
    const shortBlob = new Uint8Array([0x20, ...new Array(8).fill(0xaa), ...merchantPub]);
    expect(() => decryptStatementData(merchantPriv, shortBlob)).toThrow(EciesError);
  });

  it("rejects a low-order ephemeral key instead of using the all-zero secret", () => {
    expect(() => deriveAeadKey(merchantPriv, new Uint8Array(32))).toThrow(EciesError);
  });

  it("rejects a legacy 33-byte P-256 key", () => {
    expect(() => deriveAeadKey(merchantPriv, new Uint8Array(33).fill(2))).toThrow(EciesError);
  });
});
