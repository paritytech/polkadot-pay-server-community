// SPDX-License-Identifier: GPL-3.0-or-later
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { AmountError, COIN_SECRET_BYTES, encryptPaymentData, parseAmount, topicHex, X25519_KEY_BYTES } from "@parity/polkadot-pay";
import {
  cashCents,
  type CoinFinality,
  type CoinReading,
  type CoinSnapshot,
  type CoinTransferHooks,
  type CoinTransferResult,
  type EngineLogger,
  type PaymentStore,
  type SettlementChain,
  type StatementSource,
} from "@parity/polkadot-pay-engine";

const PLANKS_PER_CENT = 10_000n;
const DECIMALS = 6;
const COIN_MAXIMUM_AGE = 16;
const SOURCE_AGE = 1;
const DEEPLINK_PROTOCOL = "polkadotapp:";
const DEEPLINK_HOST = "pay";
const DEEPLINK_PATH = "/cheque";
const PAYMENT_ID = /^[a-zA-Z0-9]+$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const EVERY_PAYMENT = Number.MAX_SAFE_INTEGER;

export type SimulationErrorCode = "invalid_deeplink" | "payment_not_waiting";

export class SimulationError extends Error {
  constructor(
    readonly code: SimulationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SimulationError";
  }
}

export type SimulatedStatementSource = StatementSource & { connectionState(): "connected" };

export interface SimulatedNetwork {
  statements: SimulatedStatementSource;
  chain: SettlementChain;
  pay(deeplink: string): Promise<void>;
}

export interface SimulatedNetworkOptions {
  includeAfterMs: number;
  finalizeAfterMs: number;
  logger?: EngineLogger;
}

interface ParsedDeeplink {
  id: string;
  amount: string;
  merchantPublicKey: Uint8Array;
}

interface SimulatedCoin {
  cents: bigint;
  location: "source" | "purse";
  includedAtMs: number | null;
}

const silentLogger: EngineLogger = { debug() {}, info() {}, warn() {}, error() {} };

function decodeBase64Url(text: string): Uint8Array {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function invalidDeeplink(reason: string): SimulationError {
  return new SimulationError("invalid_deeplink", `Not a payment link: ${reason}.`);
}

export function parseChequeDeeplink(deeplink: string): ParsedDeeplink {
  let url: URL;
  try {
    url = new URL(deeplink);
  } catch {
    throw invalidDeeplink("the link is not a URL");
  }
  if (url.protocol !== DEEPLINK_PROTOCOL || url.hostname !== DEEPLINK_HOST || url.pathname !== DEEPLINK_PATH) {
    throw invalidDeeplink("expected polkadotapp://pay/cheque");
  }
  const id = url.searchParams.get("id");
  if (id === null || !PAYMENT_ID.test(id)) throw invalidDeeplink("missing or malformed id");
  let amount: string;
  try {
    amount = parseAmount(url.searchParams.get("amount") ?? "");
  } catch (error) {
    if (error instanceof AmountError) throw invalidDeeplink("missing or malformed amount");
    throw error;
  }
  const key = url.searchParams.get("key");
  if (key === null || !BASE64URL.test(key)) throw invalidDeeplink("missing or malformed key");
  let merchantPublicKey: Uint8Array;
  try {
    merchantPublicKey = decodeBase64Url(key);
  } catch {
    throw invalidDeeplink("key is not valid base64url");
  }
  if (merchantPublicKey.length !== X25519_KEY_BYTES) throw invalidDeeplink("key must be a 32-byte X25519 public key");
  return { id, amount, merchantPublicKey };
}

function compactLength(value: number): string {
  const hex = (bytes: number[]) => bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (value < 1 << 6) return hex([value << 2]);
  if (value < 1 << 14) return hex([((value & 0x3f) << 2) | 0b01, value >> 6]);
  if (value < 2 ** 30) return hex([((value & 0x3f) << 2) | 0b10, (value >> 6) & 0xff, (value >> 14) & 0xff, value >> 22]);
  throw new Error("statement data is too large");
}

function statementHex(data: Uint8Array): string {
  return `0x${[
    compactLength(5),
    "00",
    "00",
    "00".repeat(64),
    "00".repeat(32),
    "02",
    "00".repeat(8),
    "03",
    "00".repeat(32),
    "04",
    "00".repeat(32),
    "08",
    compactLength(data.length),
    bytesToHex(data),
  ].join("")}`;
}

function binaryDenominations(cents: bigint): bigint[] {
  const denominations: bigint[] = [];
  for (let bit = 0n; cents >> bit > 0n; bit += 1n) {
    if ((cents >> bit) & 1n) denominations.push(1n << bit);
  }
  return denominations;
}

function secretFingerprint(coinSecret: Uint8Array): string {
  return bytesToHex(sha256(coinSecret).subarray(0, 16));
}

const sourceAddress = (coinSecret: Uint8Array): string => `simulated-coin-${secretFingerprint(coinSecret)}`;
const purseAddress = (coinSecret: Uint8Array): string => `simulated-purse-${secretFingerprint(coinSecret)}`;

export function createSimulatedNetwork(options: SimulatedNetworkOptions): SimulatedNetwork {
  const log = options.logger ?? silentLogger;
  const handlers = new Map<string, (hexStatements: string[]) => void>();
  const coins = new Map<string, SimulatedCoin>();

  const statements: SimulatedStatementSource = {
    start() {},
    stop() {},
    subscribe(topic, onHexStatements) {
      handlers.set(topic, onHexStatements);
    },
    unsubscribe(topic) {
      handlers.delete(topic);
    },
    connectionState: () => "connected",
  };

  function isFinal(coin: SimulatedCoin): boolean {
    return coin.location === "purse" && coin.includedAtMs !== null && Date.now() >= coin.includedAtMs + options.finalizeAfterMs;
  }

  function reading(secret: Uint8Array, at: "best" | "finalized"): CoinReading {
    const purse = coins.get(purseAddress(secret));
    if (purse !== undefined && (at === "best" || isFinal(purse))) {
      return { disposition: "purse", planks: purse.cents * PLANKS_PER_CENT };
    }
    const source = coins.get(sourceAddress(secret));
    if (source !== undefined && source.location === "source") {
      return { disposition: "source", planks: source.cents * PLANKS_PER_CENT, age: SOURCE_AGE };
    }
    return { disposition: "missing" };
  }

  const chain: SettlementChain = {
    destinationAddress: "simulated-settlement-destination",
    coinMaximumAge: COIN_MAXIMUM_AGE,

    coinAddress: sourceAddress,

    async coinPresent(secret) {
      return coins.get(sourceAddress(secret))?.location === "source";
    },

    async readCoins(secrets, at = "best"): Promise<CoinSnapshot> {
      return { coins: secrets.map((secret) => reading(secret, at)), decimals: DECIMALS };
    },

    async coinFinality(secret): Promise<CoinFinality> {
      const purse = coins.get(purseAddress(secret));
      if (purse === undefined) return "reverted";
      return isFinal(purse) ? "finalized" : "pending";
    },

    async transferCoin(secret, hooks?: CoinTransferHooks): Promise<CoinTransferResult> {
      const address = sourceAddress(secret);
      const coin = coins.get(address);
      if (coin === undefined) throw new Error(`simulated coin ${address} does not exist`);
      if (coin.location === "purse") return { status: "transferred", txHash: null };
      const txHash = `0x${bytesToHex(crypto.getRandomValues(new Uint8Array(32)))}`;
      log.info({ event: "SIMULATED coin claim submitted", coinAddress: address, txHash });
      await hooks?.onSubmitted?.(txHash);
      await Bun.sleep(options.includeAfterMs);
      coin.location = "purse";
      coins.set(purseAddress(secret), { cents: coin.cents, location: "purse", includedAtMs: Date.now() });
      log.info({ event: "SIMULATED coin claim included", coinAddress: address, txHash });
      await hooks?.onIncluded?.(txHash);
      return { status: "transferred", txHash };
    },

    async close() {},
  };

  function mintCoins(amount: string): Uint8Array[] {
    return binaryDenominations(cashCents(amount)).map((cents) => {
      const secret = crypto.getRandomValues(new Uint8Array(COIN_SECRET_BYTES));
      coins.set(sourceAddress(secret), { cents, location: "source", includedAtMs: null });
      return secret;
    });
  }

  async function pay(deeplink: string): Promise<void> {
    const { id, amount, merchantPublicKey } = parseChequeDeeplink(deeplink);
    const deliver = handlers.get(topicHex(id));
    if (deliver === undefined) {
      throw new SimulationError("payment_not_waiting", "No payment is waiting for this link. It may be paid, canceled or expired.");
    }
    const minted = mintCoins(amount);
    const envelope = encryptPaymentData({
      merchantPublicKey,
      payload: { amount, timestamp: BigInt(Date.now()), coins: minted, id },
    });
    log.warn({ event: "SIMULATED cheque published", paymentId: id, amount, coinCount: minted.length });
    deliver([statementHex(envelope)]);
  }

  return { statements, chain, pay };
}

export interface SimulatedPendingPayment {
  id: string;
  amount: string;
  display_name: string | null;
  deeplink: string;
}

export interface SimulationApi {
  listPending(): Promise<SimulatedPendingPayment[]>;
  pay(deeplink: string): Promise<void>;
}

export function createSimulationApi(network: SimulatedNetwork, store: PaymentStore, now: () => number = Date.now): SimulationApi {
  return {
    async listPending() {
      const pending = await store.listOldestByStatus(["pending"], EVERY_PAYMENT);
      return pending
        .filter((payment) => payment.expiresAt > now())
        .reverse()
        .map((payment) => ({ id: payment.id, amount: payment.amount, display_name: payment.displayName, deeplink: payment.deeplink }));
    },
    pay: (deeplink) => network.pay(deeplink),
  };
}
