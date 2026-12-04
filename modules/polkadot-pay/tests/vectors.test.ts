// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * Runs vectors/v1.json, the file every implementation of the cheque format
 * shares. The agreement step is pinned to RFC 7748 §6.1 and the AEAD framing to
 * RFC 8439 §2.8.2, so any drift from the Polkadot App sender flips these.
 */
import { describe, expect, it } from "bun:test";

import { x25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import {
  AmountError,
  buildChequeDeeplink,
  CodecError,
  decryptAeadBlob,
  decryptStatementData,
  deriveAeadKey,
  EciesError,
  encodePaymentProcessorPaymentDataV1,
  encryptPaymentData,
  parseAmount,
  topicHex,
} from "../src/index.js";
import vectors from "../vectors/v1.json" with { type: "json" };

const { cheque } = vectors;
const merchantPriv = hexToBytes(cheque.inputs.merchantPrivKey);
const merchantPub = hexToBytes(cheque.inputs.merchantPubKey);
const ephemeralPriv = hexToBytes(cheque.inputs.ephemeralPrivKey);
const payload = {
  amount: cheque.payload.amount,
  timestamp: BigInt(cheque.payload.timestampMs),
  coins: cheque.payload.coins.map(hexToBytes),
  id: cheque.payload.id,
};

describe("cheque: payer side reproduces the App's bytes", () => {
  it("agrees on the RFC 7748 §6.1 shared secret", () => {
    expect(bytesToHex(x25519.getSharedSecret(ephemeralPriv, merchantPub))).toBe(cheque.intermediate.sharedSecret);
  });

  it("derives the same AEAD key on both sides of the agreement", () => {
    expect(bytesToHex(deriveAeadKey(ephemeralPriv, merchantPub))).toBe(cheque.intermediate.aeadKey);
    expect(bytesToHex(deriveAeadKey(merchantPriv, hexToBytes(cheque.wire.ephemeralPubKey)))).toBe(cheque.intermediate.aeadKey);
  });

  it("encodes the payload to the committed SCALE plaintext", () => {
    expect(bytesToHex(encodePaymentProcessorPaymentDataV1(payload))).toBe(cheque.wire.plaintextScale);
  });

  it("encrypts to the committed statement data", () => {
    const envelope = encryptPaymentData({
      merchantPublicKey: merchantPub,
      payload,
      ephemeralPrivateKey: ephemeralPriv,
      nonce: hexToBytes(cheque.inputs.nonce),
    });
    expect(bytesToHex(envelope)).toBe(cheque.wire.envelopeBytes);
  });
});

describe("cheque: merchant side opens it", () => {
  it("decrypts the committed statement data to the payload", () => {
    const { envelope, payload: opened } = decryptStatementData(merchantPriv, hexToBytes(cheque.wire.envelopeBytes));
    expect(bytesToHex(envelope.ephemeralPublicKey)).toBe(cheque.wire.ephemeralPubKey);
    expect(bytesToHex(envelope.encryptedData)).toBe(cheque.wire.encryptedData);
    expect(opened.amount).toBe(payload.amount);
    expect(opened.timestamp).toBe(payload.timestamp);
    expect(opened.id).toBe(payload.id);
    expect(opened.coins.map(bytesToHex)).toEqual(cheque.payload.coins);
  });

  for (const failure of vectors.decryptFailures) {
    it(`refuses: ${failure.name}`, () => {
      let thrown: unknown;
      try {
        decryptStatementData(hexToBytes(failure.merchantPrivKey), hexToBytes(failure.envelopeBytes));
      } catch (error) {
        thrown = error;
      }
      expect(thrown instanceof CodecError || thrown instanceof EciesError).toBe(true);
    });
  }

  it("opens the RFC 8439 §2.8.2 ChaCha20-Poly1305 vector (no AAD)", () => {
    const key = hexToBytes("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const blob = hexToBytes(
      "070000004041424344454647" +
        "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
        "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
        "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
        "3ff4def08e4b7a9de576d26586cec64b6116" +
        "6a23a4681fd59456aea1d29f82477216",
    );
    expect(new TextDecoder().decode(decryptAeadBlob(key, blob))).toBe(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
  });
});

describe("statement topics", () => {
  for (const { id, topic } of vectors.topics) {
    it(`derives the topic for ${id}`, () => {
      expect(topicHex(id)).toBe(topic);
    });
  }
});

describe("amounts", () => {
  for (const { input, canonical } of vectors.amounts.valid) {
    it(`accepts ${JSON.stringify(input)} as ${canonical}`, () => {
      expect<string>(parseAmount(input)).toBe(canonical);
    });
  }
  for (const { input, reason } of vectors.amounts.invalid) {
    it(`refuses ${JSON.stringify(input)} (${reason}) instead of rounding it`, () => {
      let thrown: unknown;
      try {
        parseAmount(input);
      } catch (error) {
        thrown = error;
      }
      expect<string | undefined>(thrown instanceof AmountError ? thrown.reason : undefined).toBe(reason);
    });
  }
});

describe("payment links", () => {
  for (const { id, amount, publicKey, link, ...rest } of vectors.deeplinks) {
    it(`builds the link for ${id}`, () => {
      const name = "name" in rest ? rest.name : undefined;
      expect(buildChequeDeeplink({ id, amount, publicKey: hexToBytes(publicKey), name })).toBe(link);
    });
  }
});
