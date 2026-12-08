// SPDX-License-Identifier: GPL-3.0-or-later
import { COIN_SECRET_BYTES, encryptPaymentData, topicHex } from "@parity/polkadot-pay";
import { createPaymentEngine, createSecretBox } from "@parity/polkadot-pay-engine";
import { createMemoryStore } from "@parity/polkadot-pay-engine/memory";

const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const fromHex = (hex) => Uint8Array.from(hex.match(/../g), (pair) => Number.parseInt(pair, 16));

function compactLength(value) {
  if (value < 64) return toHex([value << 2]);
  return toHex([((value & 0b00111111) << 2) | 0b01, value >> 6]);
}

function chequeStatement({ id, publicKeyHex, amount, coin }) {
  const envelope = encryptPaymentData({
    merchantPublicKey: fromHex(publicKeyHex),
    ephemeralPrivateKey: crypto.getRandomValues(new Uint8Array(32)),
    nonce: crypto.getRandomValues(new Uint8Array(12)),
    payload: { amount, timestamp: BigInt(Date.now()), coins: [coin], id },
  });
  return `0x${compactLength(1)}08${compactLength(envelope.length)}${toHex(envelope)}`;
}

function createInlineChain() {
  const coins = new Map();
  return {
    destinationAddress: "smoke-destination",
    coinMaximumAge: 16,
    coinAddress: (secret) => `coin-${toHex(secret.subarray(0, 8))}`,
    fund(secret, planks) {
      coins.set(this.coinAddress(secret), { disposition: "source", planks, age: 0 });
    },
    async coinPresent(secret) {
      return coins.get(this.coinAddress(secret))?.disposition === "source";
    },
    async readCoins(secrets) {
      return { coins: secrets.map((secret) => coins.get(this.coinAddress(secret)) ?? { disposition: "missing" }), decimals: 2 };
    },
    async coinFinality(secret) {
      return coins.get(this.coinAddress(secret))?.disposition === "purse" ? "finalized" : "reverted";
    },
    async transferCoin(secret, hooks) {
      const coin = coins.get(this.coinAddress(secret));
      coins.set(this.coinAddress(secret), { disposition: "purse", planks: coin.planks });
      await hooks?.onIncluded?.("0x01");
      return { status: "transferred", txHash: "0x01" };
    },
    async close() {},
  };
}

function createInlineStatements() {
  const handlers = new Map();
  return {
    start() {},
    stop() {},
    subscribe: (topic, onHexStatements) => handlers.set(topic, onHexStatements),
    unsubscribe: (topic) => handlers.delete(topic),
    deliver: (topic, hexStatements) => handlers.get(topic)?.(hexStatements),
  };
}

const store = createMemoryStore();
const chain = createInlineChain();
const statements = createInlineStatements();
const engine = createPaymentEngine({
  network: "node-smoke",
  store,
  statements,
  chain,
  secrets: createSecretBox(crypto.getRandomValues(new Uint8Array(32))),
  timings: { sweepIntervalMs: 50, settlementPollMs: 20, finalityPollMs: 20, claimRetryBaseMs: 10, coinDetectWindowMs: 50, coinDetectPollMs: 10 },
});

const settled = new Promise((resolve, reject) => {
  engine.onEvent((event) => {
    if (event.type === "payment.settled") resolve(event.payment);
    if (event.type === "payment.failed") reject(new Error(`payment failed: ${event.payment.lastError}`));
  });
});
const timeout = setTimeout(() => {
  console.error("timed out waiting for settlement");
  process.exit(1);
}, 10_000);

await engine.start();
const payment = await engine.createPayment({ amount: "12.50", displayName: "Node smoke" });
const coin = crypto.getRandomValues(new Uint8Array(COIN_SECRET_BYTES));
chain.fund(coin, 1250n);
const record = await store.get(payment.id);
statements.deliver(topicHex(payment.id), [chequeStatement({ id: payment.id, publicKeyHex: record.publicKeyHex, amount: payment.amount, coin })]);

const result = await settled;
clearTimeout(timeout);
await engine.stop();
console.log(result.status);
