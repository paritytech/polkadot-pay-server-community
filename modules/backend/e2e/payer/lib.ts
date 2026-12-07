// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * Scripted Polkadot App payer for end-to-end tests: pays a `polkadotapp://pay/cheque`
 * link with real Coinage coins exactly as the App does — move coins to fresh one-time
 * coin keys, then post their secrets, encrypted to the merchant's X25519 key, as a
 * statement on the People chain under `blake2b256("pay-w3s:" + id)`.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { bytesToNumberLE, numberToBytesLE } from "@noble/curves/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { sr25519CreateDerive } from "@polkadot-labs/hdkd";
import { entropyToMiniSecret, mnemonicToEntropy, sr25519, ss58Address } from "@polkadot-labs/hdkd-helpers";
import { HDKD, getPublicKey, secretFromSeed, sign } from "@scure/sr25519";
import { createClient, type PolkadotClient } from "polkadot-api";
import { getWsProvider } from "polkadot-api/ws";
import { str } from "scale-ts";

import { encodePaymentProcessorEncryptedPayloadV1, encodePaymentProcessorPaymentDataV1 } from "../../src/modules/payments/v1/wire/codec.ts";
import { buildGeneralTransaction } from "../../src/modules/settlement/coinage/general-tx.ts";
import { blake2_256 } from "../../src/modules/settlement/coinage/scale.ts";
import {
  COINAGE_ORIGIN_EXTENSIONS,
  coinSecretToEd25519Bytes,
  encodedCallBytes,
} from "../../src/modules/settlement/settlement.chain.ts";

export const PEOPLE_RPC_URL = "wss://paseo-people-next-system-rpc.polkadot.io";
/** Wallet coin keys live at `//payer//coin//<slot>`; slots are scanned in order. */
export const WALLET_SLOTS = 64;
/** The payer's Coinage instance (pUSD on Paseo Next V2). Its `asset_unit` is one cent. */
export const COINAGE_INSTANCE = 0;
// paritytech/individuality-community: runtimes/next-people-paseo/src/people.rs (`MaximumAge = ConstU16<16>`).
export const MAXIMUM_COIN_AGE = 16;

const ED25519_ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
const toHex = (bytes: Uint8Array): string => "0x" + Buffer.from(bytes).toString("hex");

export type Cheque = { id: string; amount: string; cents: bigint; merchantKey: Uint8Array };

export function parseCheque(link: string): Cheque {
  const url = new URL(link);
  if (url.protocol !== "polkadotapp:" || url.host !== "pay" || url.pathname !== "/cheque") {
    throw new Error(`not a polkadotapp://pay/cheque link: ${link}`);
  }
  const id = url.searchParams.get("id");
  const amount = url.searchParams.get("amount");
  const key = url.searchParams.get("key");
  if (!id || !amount || !key) throw new Error("cheque link needs id, amount and key");
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount);
  if (!match) throw new Error(`unsupported amount ${amount}`);
  const cents = BigInt(match[1]!) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
  const merchantKey = new Uint8Array(Buffer.from(key, "base64url"));
  if (merchantKey.length !== 32) throw new Error(`merchant key must be 32 bytes (got ${merchantKey.length})`);
  return { id, amount: `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`, cents, merchantKey };
}

export type Keypair = { publicKey: Uint8Array; sign: (message: Uint8Array) => Uint8Array };

export function walletKeypair(mnemonic: string, slot: number): Keypair {
  return sr25519CreateDerive(entropyToMiniSecret(mnemonicToEntropy(mnemonic)))(`//payer//coin//${slot}`);
}

/**
 * The App's account for a reserved product: `//product//<productId>/<index 0>`, the last
 * junction soft and carrying the RFC-0022 32-byte index. Statements are signed by the
 * identity product's account (`peopl.<tld>` on current Apps, `uid.<tld>` on older ones).
 */
export function productAccountKeypair(mnemonic: string, productId: string): Keypair {
  const junction = (value: string): Uint8Array => {
    const encoded = str.enc(value);
    if (encoded.length > 32) return blake2b(encoded, { dkLen: 32 });
    const code = new Uint8Array(32);
    code.set(encoded);
    return code;
  };
  const index = new Uint8Array(32);
  index.set(blake2b(new TextEncoder().encode("product-account-index"), { dkLen: 32 }).subarray(0, 28), 4);
  const root = secretFromSeed(entropyToMiniSecret(mnemonicToEntropy(mnemonic)));
  const derived = HDKD.secretSoft(HDKD.secretHard(HDKD.secretHard(root, junction("product")), junction(productId)), index);
  return { publicKey: getPublicKey(derived), sign: (message) => sign(derived, message) };
}

/** A fresh one-time coin key in the App's wire format: canonical schnorrkel scalar ‖ nonce. */
export function randomCoinSecret(): Uint8Array {
  const random = crypto.getRandomValues(new Uint8Array(96));
  const scalar = bytesToNumberLE(random.subarray(0, 64)) % ED25519_ORDER;
  const secret = new Uint8Array(64);
  secret.set(numberToBytesLE(scalar, 32), 0);
  secret.set(random.subarray(64, 96), 32);
  return secret;
}

export function coinSecretAddress(coinSecret: Uint8Array): string {
  return ss58Address(sr25519.getPublicKey(coinSecretToEd25519Bytes(coinSecret)));
}

/** Coin value in cents: `asset_unit` (one cent of pUSD) times two to the coin's exponent. */
export function coinCents(exponent: number): bigint {
  return 1n << BigInt(exponent);
}

/**
 * The coins to spend: an exact subset when one exists, otherwise the smallest
 * overpaying one. Coins are powers of two, so exact change is often missing.
 */
export function selectCoins<T extends { cents: bigint }>(coins: T[], target: bigint): T[] | null {
  const best = new Map<bigint, number[]>([[0n, []]]);
  for (let index = 0; index < coins.length; index += 1) {
    for (const [sum, picked] of [...best]) {
      const next = sum + coins[index]!.cents;
      if (!best.has(next)) best.set(next, [...picked, index]);
    }
  }
  const sums = [...best.keys()].filter((sum) => sum >= target).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const chosen = sums[0];
  return chosen === undefined ? null : best.get(chosen)!.map((index) => coins[index]!);
}

export class PeopleChain {
  readonly client: PolkadotClient;

  constructor(readonly rpcUrl = PEOPLE_RPC_URL) {
    this.client = createClient(getWsProvider(rpcUrl));
  }

  private get api() {
    return this.client.getUnsafeApi();
  }

  async coinAt(address: string): Promise<{ instance: number; exponent: number; age: number } | null> {
    const coin = (await this.api.query.Coinage.CoinsByOwner.getValue(address, { at: "best" })) as
      | { instance_id: number; value: number; age: number }
      | undefined;
    return coin ? { instance: Number(coin.instance_id), exponent: Number(coin.value), age: Number(coin.age) } : null;
  }

  /** Moves the coin owned by `owner` to `to` (fee-free v5 general transaction) and waits for best-block inclusion. */
  async transferCoin(owner: Keypair, to: string): Promise<string> {
    const callBytes = await encodedCallBytes(this.api.tx.Coinage.transfer({ to }));
    const [block, chainSpec, version] = await Promise.all([
      this.client.getFinalizedBlock(),
      this.client.getChainSpecData(),
      this.api.constants.System.Version() as Promise<{ spec_version: number; transaction_version: number }>,
    ]);
    const extrinsic = buildGeneralTransaction(
      {
        metadata: await this.client.getMetadata(block.hash),
        genesisHash: chainSpec.genesisHash,
        specVersion: version.spec_version,
        transactionVersion: version.transaction_version,
      },
      callBytes,
      owner,
      COINAGE_ORIGIN_EXTENSIONS,
    );
    const txHash = toHex(blake2_256(extrinsic));
    const included = Promise.withResolvers<void>();
    const subscription = this.client.submitAndWatch(extrinsic).subscribe({
      next: (event: { type: string; found?: boolean; ok?: boolean; dispatchError?: unknown; error?: unknown }) => {
        if (event.type === "txBestBlocksState" && event.found) {
          if (event.ok) included.resolve();
          else included.reject(new Error(`coin transfer ${txHash} failed: ${JSON.stringify(event.dispatchError)}`));
        } else if (event.type === "txInvalid" || event.type === "txDropped") {
          included.reject(new Error(`coin transfer ${txHash} ${event.type}: ${JSON.stringify(event.error)}`));
        }
      },
      error: included.reject,
    });
    try {
      await included.promise;
    } finally {
      subscription.unsubscribe();
    }
    return txHash;
  }

  destroy(): void {
    this.client.destroy();
  }
}

/** The SCALE envelope the App posts: the payment encrypted to the merchant's X25519 key. */
export function encryptPayment(cheque: Cheque, coinSecrets: Uint8Array[]): Uint8Array {
  const ephemeral = x25519.utils.randomSecretKey();
  const aeadKey = hkdf(sha256, x25519.getSharedSecret(ephemeral, cheque.merchantKey), new Uint8Array(0), new Uint8Array(0), 32);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encodePaymentProcessorPaymentDataV1({
    amount: cheque.amount,
    timestamp: BigInt(Date.now()),
    coins: coinSecrets,
    id: cheque.id,
  });
  const sealed = chacha20poly1305(aeadKey, nonce).encrypt(plaintext);
  const encryptedData = new Uint8Array(12 + sealed.length);
  encryptedData.set(nonce);
  encryptedData.set(sealed, 12);
  return encodePaymentProcessorEncryptedPayloadV1({ encryptedData, ephemeralPublicKey: x25519.getPublicKey(ephemeral) });
}

export function paymentTopic(id: string): Uint8Array {
  return blake2b(new TextEncoder().encode(`pay-w3s:${id}`), { dkLen: 32 });
}

const compactLength = (length: number): Uint8Array => {
  if (length < 1 << 6) return Uint8Array.of(length << 2);
  if (length < 1 << 14) return Uint8Array.of(((length << 2) | 1) & 0xff, length >> 6);
  if (length < 1 << 30) {
    const value = (length << 2) | 2;
    return Uint8Array.of(value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff);
  }
  throw new Error("statement data too large");
};

const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

/**
 * A signed statement as the App builds it: expiry (u32::MAX ‖ priority = now), topic1 and
 * data, proven by an sr25519 signature over the encoded fields that follow the proof.
 */
export function signedStatement(signer: Keypair, topic: Uint8Array, data: Uint8Array): Uint8Array {
  const expiry = new Uint8Array(8);
  new DataView(expiry.buffer).setBigUint64(0, (0xffff_ffffn << 32n) | BigInt(Math.floor(Date.now() / 1000)), true);
  const fields = concatBytes(Uint8Array.of(2), expiry, Uint8Array.of(4), topic, Uint8Array.of(8), compactLength(data.length), data);
  const proof = concatBytes(Uint8Array.of(0, 0), signer.sign(fields), signer.publicKey);
  return concatBytes(compactLength(4), proof, fields);
}

/** `statement_submit` over a one-shot JSON-RPC WebSocket; returns the node's verdict. */
export async function submitStatement(rpcUrl: string, statement: Uint8Array): Promise<unknown> {
  const socket = new WebSocket(rpcUrl);
  try {
    const opened = Promise.withResolvers<void>();
    socket.onopen = () => opened.resolve();
    socket.onerror = () => opened.reject(new Error(`cannot connect to ${rpcUrl}`));
    await opened.promise;
    const verdict = Promise.withResolvers<unknown>();
    socket.onmessage = (message) => {
      const reply = JSON.parse(String(message.data)) as { id?: number; result?: unknown; error?: unknown };
      if (reply.id !== 1) return;
      if (reply.error) verdict.reject(new Error(`statement_submit: ${JSON.stringify(reply.error)}`));
      else verdict.resolve(reply.result);
    };
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "statement_submit", params: [toHex(statement)] }));
    return await verdict.promise;
  } finally {
    socket.close();
  }
}
