// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
// Not from "polkadot-api": another test file replaces that module for the whole run.
import { Enum } from "@polkadot-api/substrate-bindings";

import { buildGeneralTransaction, type GeneralTxContext } from "../src/modules/settlement/coinage/general-tx.ts";
import { blake2_256 } from "../src/modules/settlement/coinage/scale.ts";

/**
 * Runtime metadata of the Paseo Next V2 People chain at spec 3006000, gzipped. A transaction built by this code
 * from the same metadata was checked against that runtime with `TaggedTransactionQueue_validate_transaction`:
 * it got past signature verification (rejected only for having no coin), and `BadProof` with one signature bit
 * flipped. Refresh the fixture and the expected bytes together when the extension pipeline changes.
 */
const metadata = new Uint8Array(
  Bun.gunzipSync(readFileSync(new URL("./fixtures/people-next-v2-metadata.scale.gz", import.meta.url))),
);

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const unhex = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, "hex"));
const u32le = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
};
const join = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((part) => [...part]));

const GENESIS = "c5af1826b31493f08b7e2a823842f98575b806a784126f28da9608c68665afa5";
const ctx: GeneralTxContext = { metadata, genesisHash: `0x${GENESIS}`, specVersion: 3_006_000, transactionVersion: 1 };
const publicKey = new Uint8Array(32).fill(0x11);
const signature = new Uint8Array(64).fill(0xab);
// The builder treats the call as opaque bytes.
const call = unhex("3307" + "22".repeat(32));
const origin = {
  AsPerson: undefined,
  AsProofOfInkParticipant: undefined,
  ScoreAsParticipant: undefined,
  GameAsInvited: undefined,
  PeopleLiteAuth: undefined,
  AsMember: undefined,
  AsCoinage: Enum("AsCoin"),
  AsResources: undefined,
  HonourAuth: undefined,
  AuthorizeCall: undefined,
  RestrictOrigins: true,
};

const EXPECTED = 
  "59024501" +
  // VerifyMultiSignature: Signed, Sr25519 signature, account.
  "0101" + "ab".repeat(64) + "11".repeat(32) +
  // Origin extensions through StorageWeightReclaim: AsCoinage = AsCoin, RestrictOrigins = true, immortal, nonce 0, no tip.
  "00000000000001000000010000000000" +
  "3307" + "22".repeat(32);

describe("buildGeneralTransaction", () => {
  it("encodes a v5 general transaction for the People chain's coin pipeline", () => {
    const signed: Uint8Array[] = [];
    const extrinsic = buildGeneralTransaction(ctx, call, { publicKey, sign: (message) => (signed.push(message), signature) }, origin);

    expect(hex(extrinsic)).toBe(EXPECTED);
    expect(signed.length).toBe(1);
  });

  it("signs the hash of extension version, call, and the explicit and implicit data of the extensions after the signature", () => {
    const signed: Uint8Array[] = [];
    const extrinsic = buildGeneralTransaction(ctx, call, { publicKey, sign: (message) => (signed.push(message), signature) }, origin);

    // compact length (2 bytes), 0x45 (v5, general), extension version 1.
    expect(hex(extrinsic.subarray(2, 4))).toBe("4501");
    // VerifyMultiSignature: Signed(0x01) { Sr25519(0x01) signature, account }.
    const verify = extrinsic.subarray(4, 4 + 2 + 64 + 32);
    expect(hex(verify)).toBe("0101" + hex(signature) + hex(publicKey));
    expect(hex(extrinsic.subarray(extrinsic.length - call.length))).toBe(hex(call));

    const followingExplicit = extrinsic.subarray(4 + verify.length, extrinsic.length - call.length);
    const implication = join(
      Uint8Array.of(1),
      call,
      followingExplicit,
      u32le(ctx.specVersion),
      u32le(ctx.transactionVersion),
      unhex(GENESIS), // CheckGenesis
      unhex(GENESIS), // CheckMortality, immortal
      Uint8Array.of(0), // CheckMetadataHash, disabled
    );
    expect(hex(signed[0]!)).toBe(hex(blake2_256(implication)));
  });

  it("gives every coin its own signature payload", () => {
    const payloads = [call, unhex("3307" + "33".repeat(32))].map((callBytes) => {
      let payload = "";
      buildGeneralTransaction(ctx, callBytes, { publicKey, sign: (message) => ((payload = hex(message)), signature) }, origin);
      return payload;
    });
    expect(payloads[0]).not.toBe(payloads[1]);
  });
});
