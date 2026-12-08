// SPDX-License-Identifier: GPL-3.0-or-later
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { COIN_SECRET_BYTES, encryptPaymentData } from "@parity/polkadot-pay";

import type {
  CoinFinality,
  CoinReading,
  CoinSnapshot,
  CoinTransferHooks,
  CoinTransferResult,
  SettlementChain,
} from "../../src/chain/settlement.chain.js";
import type { StatementSource } from "../../src/types.js";

export function coinSecret(fill: number): Uint8Array {
  return new Uint8Array(COIN_SECRET_BYTES).fill(fill);
}

interface FakeCoin {
  disposition: "missing" | "source" | "purse";
  planks: bigint | null;
  age: number;
}

export class FakeChain implements SettlementChain {
  readonly destinationAddress = "settlement-destination";
  readonly coinMaximumAge = 16;
  readonly decimals = 2;
  readonly coins = new Map<string, FakeCoin>();
  readonly transfers: string[] = [];
  readonly includedHooks = new Map<string, CoinTransferHooks | undefined>();
  readonly transferFailures: Error[] = [];
  alwaysFailTransfers: Error | null = null;
  claimsDroppedBeforeBestHeadRead = 0;
  bestHeadReadFailure: Error | null = null;

  coinAddress(secret: Uint8Array): string {
    return `coin-${secret[0]}`;
  }

  fund(secret: Uint8Array, planks: bigint | null, age = 0): void {
    this.coins.set(this.coinAddress(secret), { disposition: "source", planks, age });
  }

  coin(secret: Uint8Array): FakeCoin {
    const coin = this.coins.get(this.coinAddress(secret));
    if (!coin) throw new Error(`unknown coin ${this.coinAddress(secret)}`);
    return coin;
  }

  async coinPresent(secret: Uint8Array): Promise<boolean> {
    return this.coins.get(this.coinAddress(secret))?.disposition === "source";
  }

  async readCoins(secrets: readonly Uint8Array[]): Promise<CoinSnapshot> {
    const everyCoinClaimed = secrets.every((secret) => this.coins.get(this.coinAddress(secret))?.disposition === "purse");
    if (everyCoinClaimed && this.bestHeadReadFailure) throw this.bestHeadReadFailure;
    const coins = secrets.map((secret): CoinReading => {
      const coin = this.coins.get(this.coinAddress(secret));
      if (!coin || coin.disposition === "missing") return { disposition: "missing" };
      if (coin.disposition === "purse") return { disposition: "purse", planks: coin.planks };
      return { disposition: "source", planks: coin.planks, age: coin.age };
    });
    return { coins, decimals: this.decimals };
  }

  async coinFinality(secret: Uint8Array): Promise<CoinFinality> {
    return this.coin(secret).disposition === "purse" ? "pending" : "reverted";
  }

  async transferCoin(secret: Uint8Array, hooks?: CoinTransferHooks): Promise<CoinTransferResult> {
    const address = this.coinAddress(secret);
    this.transfers.push(address);
    const failure = this.alwaysFailTransfers ?? this.transferFailures.shift();
    if (failure) throw failure;
    this.coin(secret).disposition = "purse";
    const txHash = `0x${this.transfers.length.toString(16).padStart(4, "0")}`;
    this.includedHooks.set(txHash, hooks);
    await hooks?.onIncluded?.(txHash);
    if (this.claimsDroppedBeforeBestHeadRead > 0) {
      this.claimsDroppedBeforeBestHeadRead -= 1;
      this.coin(secret).disposition = "source";
    }
    return { status: "transferred", txHash };
  }

  async close(): Promise<void> {}
}

export class FakeStatements implements StatementSource {
  readonly handlers = new Map<string, (hexStatements: string[]) => void>();
  started = false;

  start(): void {
    this.started = true;
  }

  stop(): void {
    this.started = false;
  }

  subscribe(topicHex: string, onHexStatements: (hexStatements: string[]) => void): void {
    this.handlers.set(topicHex, onHexStatements);
  }

  unsubscribe(topicHex: string): void {
    this.handlers.delete(topicHex);
  }

  deliver(topicHex: string, hexStatements: string[]): boolean {
    const handler = this.handlers.get(topicHex);
    handler?.(hexStatements);
    return handler !== undefined;
  }
}

function compactEncode(value: number): string {
  if (value < 64) return (value << 2).toString(16).padStart(2, "0");
  if (value < 1 << 14) {
    return [((value & 0b00111111) << 2) | 0b01, value >> 6].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  throw new Error("value too large for compact encoding");
}

export function chequeStatement(input: { id: string; publicKeyHex: string; amount: string; coins: Uint8Array[] }): string {
  const envelope = encryptPaymentData({
    merchantPublicKey: hexToBytes(input.publicKeyHex),
    ephemeralPrivateKey: globalThis.crypto.getRandomValues(new Uint8Array(32)),
    nonce: globalThis.crypto.getRandomValues(new Uint8Array(12)),
    payload: { amount: input.amount, timestamp: 1770000000000n, coins: input.coins, id: input.id },
  });
  return `0x${[
    compactEncode(5),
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
    compactEncode(envelope.length),
    bytesToHex(envelope),
  ].join("")}`;
}
