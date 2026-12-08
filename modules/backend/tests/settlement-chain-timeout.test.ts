// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";
import { InvalidTxError } from "polkadot-api";
import type { Observable } from "rxjs";
import { Subject } from "rxjs";

import { COIN_SECRET_BYTES } from "../src/modules/payments/v1/wire/codec.ts";
import { blake2_256 } from "../src/modules/settlement/coinage/scale.ts";

type WatchEvent =
  | { type: "signed"; txHash: string }
  | { type: "txBestBlocksState"; found: false; isValid: boolean; txHash: string }
  | { type: "txBestBlocksState"; found: true; ok: boolean; txHash: string; dispatchError?: unknown }
  | { type: "finalized"; ok: boolean; txHash: string; dispatchError?: unknown };

interface CoinageTx {
  getEncodedData: () => Promise<{ asBytes: () => Uint8Array } | Uint8Array>;
}

interface CoinageApi {
  query: {
    Coinage: {
      CoinsByOwner: { getValue: (address: string, options?: unknown) => Promise<unknown> };
      Instances: { getValue: () => Promise<{ asset_id: number; asset_unit: bigint }> };
    };
    Assets: { Metadata: { getValue: () => Promise<{ decimals: number }> } };
  };
  tx: { Coinage: { transfer: (args: { to: string }) => CoinageTx } };
  constants: { System: { Version: () => Promise<{ spec_version: number; transaction_version: number }> } };
}

interface Fakes {
  setCoinPresence: (response: unknown) => void;
  setCoinResolver: (resolve: (address: string) => unknown) => void;
  presenceCalls: () => number;
  lastPresenceOptions: () => unknown;
  resetCallCount: () => void;
  awaitSubject: () => Promise<Subject<WatchEvent>>;
}

const FAKE_EXTRINSIC = new Uint8Array([0xaa, 0xbb]);

function installFakes(): Fakes {
  let coinExistsResponse: unknown = undefined;
  let coinResolver: ((address: string) => unknown) | undefined;
  let getValueCallCount = 0;
  let getValueOptions: unknown;
  let subjectResolver: ((subject: Subject<WatchEvent>) => void) | undefined;

  const fakeApi: CoinageApi = {
    query: {
      Coinage: {
        CoinsByOwner: {
          async getValue(address: string, options?: unknown): Promise<unknown> {
            getValueCallCount += 1;
            getValueOptions = options;
            return coinResolver ? coinResolver(address) : coinExistsResponse;
          },
        },
        Instances: { getValue: async () => ({ asset_id: 1, asset_unit: 1_000_000n }) },
      },
      Assets: { Metadata: { getValue: async () => ({ decimals: 6 }) } },
    },
    tx: {
      Coinage: {
        transfer(_args: { to: string }): CoinageTx {
          return {
            async getEncodedData(): Promise<{ asBytes: () => Uint8Array }> {
              return { asBytes: () => new Uint8Array([0x42]) };
            },
          };
        },
      },
    },
    constants: { System: { Version: async () => ({ spec_version: 1, transaction_version: 1 }) } },
  };

  const fakeClient = {
    getUnsafeApi(): CoinageApi {
      return fakeApi;
    },
    async getFinalizedBlock() {
      return { hash: "0x00" };
    },
    async getBestBlocks() {
      return [{ hash: "0x01" }];
    },
    async getChainSpecData() {
      return { genesisHash: "0x00" };
    },
    async getMetadata() {
      return new Uint8Array();
    },
    submitAndWatch(): Observable<WatchEvent> {
      const subject = new Subject<WatchEvent>();
      subjectResolver?.(subject);
      return subject.asObservable();
    },
    destroy(): void {},
  };

  mock.module("polkadot-api", () => ({
    createClient: () => fakeClient,
    Enum: (name: string) => ({ kind: name }),
    InvalidTxError,
  }));

  mock.module("polkadot-api/ws", () => ({
    getWsProvider: () => ({ url: "ws://fake" }),
  }));

  return {
    setCoinPresence(response): void {
      coinResolver = undefined;
      coinExistsResponse = response;
    },
    setCoinResolver(resolve): void {
      coinResolver = resolve;
    },
    presenceCalls(): number {
      return getValueCallCount;
    },
    lastPresenceOptions(): unknown {
      return getValueOptions;
    },
    resetCallCount(): void {
      getValueCallCount = 0;
    },
    awaitSubject(): Promise<Subject<WatchEvent>> {
      const { promise, resolve } = Promise.withResolvers<Subject<WatchEvent>>();
      subjectResolver = resolve;
      return promise;
    },
  };
}

const fakes = installFakes();

const { createSettlementChain } = await import("../src/modules/settlement/settlement.chain.ts");

function makeCoinSecret(): Uint8Array {
  const bytes = new Uint8Array(COIN_SECRET_BYTES);
  for (let index = 0; index < COIN_SECRET_BYTES; index++) bytes[index] = index & 0x01;
  return bytes;
}

const COIN = makeCoinSecret();
const INCLUSION_TIMEOUT_MS = 50;
const INCLUDED_TX_HASH = "0xfeedface";

const MNEMONIC = "test test test test test test test test test test test junk";
const ACCOUNT_PATH = "//test";

interface StartTransfer {
  result: ReturnType<ReturnType<typeof createSettlementChain>["transferCoin"]>;
  subject: Subject<WatchEvent>;
}
async function startTransfer(hooks?: {
  onSubmitted?: (txHash: string) => void | Promise<void>;
  onIncluded?: (txHash: string) => void | Promise<void>;
  onFinalized?: (txHash: string) => void | Promise<void>;
  onDropped?: (txHash: string, reason: string) => void | Promise<void>;
}): Promise<StartTransfer> {
  const chain = createSettlementChain({
    rpcUrl: "ws://fake",
    mnemonic: MNEMONIC,
    accountPath: ACCOUNT_PATH,
    coinMaximumAge: 16,
    inclusionTimeoutMs: INCLUSION_TIMEOUT_MS,
    buildTransaction: () => FAKE_EXTRINSIC,
  });
  const result = chain.transferCoin(COIN, hooks);
  const subject = await fakes.awaitSubject();
  return { result, subject };
}

describe("createSettlementChain — inclusion timeout reconciliation", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    fakes.setCoinPresence(undefined);
    fakes.resetCallCount();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("rejects a quiet subscription without inferring success from coin absence", async () => {
    fakes.setCoinPresence(undefined);
    const { result, subject } = await startTransfer();

    jest.advanceTimersByTime(INCLUSION_TIMEOUT_MS + 1);
    await expect(result).rejects.toThrow(/coin transfer not included within \d+ms/);
    expect(fakes.presenceCalls()).toBe(0);

    subject.complete();
  });


  it("resolves with the real txHash on inclusion before the deadline and the timer is a no-op", async () => {
    fakes.setCoinPresence({ owner: "irrelevant" });
    const onIncluded = mock((_txHash: string): void => {});
    const { result, subject } = await startTransfer({ onIncluded });

    subject.next({
      type: "txBestBlocksState",
      found: true,
      ok: true,
      txHash: INCLUDED_TX_HASH,
    });

    expect(await result).toEqual({ status: "transferred", txHash: INCLUDED_TX_HASH });
    expect(onIncluded).toHaveBeenCalledWith(INCLUDED_TX_HASH);

    jest.advanceTimersByTime(INCLUSION_TIMEOUT_MS + 1);
    await Promise.resolve();
    await Promise.resolve();
    expect(fakes.presenceCalls()).toBe(0);
  });

  it.each([
    [35, "NoCoin"],
    [36, "CoinTooOld"],
    [255, "Invalid / Custom"],
  ])("reports Coinage rejection %i as %s", async (code, name) => {
    const { result, subject } = await startTransfer();

    subject.error(new InvalidTxError({ type: "Invalid", value: { type: "Custom", value: code } }));

    await expect(result).rejects.toThrow(`coin transfer rejected: ${name} (${code})`);
  });

  it("reads the source coin's age and value together at the best block", async () => {
    const chain = createSettlementChain({
      rpcUrl: "ws://fake",
      mnemonic: MNEMONIC,
      accountPath: ACCOUNT_PATH,
      coinMaximumAge: 16,
    });
    const source = chain.coinAddress(COIN);
    fakes.setCoinResolver((address) => (address === source ? { instance_id: 0, value: -1, age: 16 } : undefined));

    expect(await chain.readCoins([COIN])).toEqual({
      decimals: 6,
      coins: [{ disposition: "source", planks: 500_000n, age: 16 }],
    });
    expect(fakes.presenceCalls()).toBe(2);
    expect(fakes.lastPresenceOptions()).toEqual({ at: "0x01" });
    await chain.close();
  });

  it("reports the purse holding even when the payer refilled the source address", async () => {
    const chain = createSettlementChain({
      rpcUrl: "ws://fake",
      mnemonic: MNEMONIC,
      accountPath: ACCOUNT_PATH,
      coinMaximumAge: 16,
    });
    const source = chain.coinAddress(COIN);
    fakes.setCoinResolver((address) =>
      address === source ? { instance_id: 0, value: 3, age: 1 } : { instance_id: 0, value: -1, age: 99 });

    expect(await chain.readCoins([COIN])).toEqual({
      decimals: 6,
      coins: [{ disposition: "purse", planks: 500_000n }],
    });
    await chain.close();
  });

  it("reports an inexact denomination as unsupported planks instead of throwing", async () => {
    const chain = createSettlementChain({
      rpcUrl: "ws://fake",
      mnemonic: MNEMONIC,
      accountPath: ACCOUNT_PATH,
      coinMaximumAge: 16,
    });
    const source = chain.coinAddress(COIN);
    fakes.setCoinResolver((address) => (address === source ? { instance_id: 0, value: -20, age: 0 } : undefined));

    expect(await chain.readCoins([COIN])).toEqual({
      decimals: 6,
      coins: [{ disposition: "source", planks: null, age: 0 }],
    });
    await chain.close();
  });

  it("queries coin presence at the best block instead of waiting for finality", async () => {
    fakes.setCoinPresence({ owner: "ready" });
    const chain = createSettlementChain({
      rpcUrl: "ws://fake",
      mnemonic: MNEMONIC,
      accountPath: ACCOUNT_PATH,
      coinMaximumAge: 16,
      inclusionTimeoutMs: INCLUSION_TIMEOUT_MS,
    });

    expect(await chain.coinPresent(COIN)).toBe(true);
    expect(fakes.lastPresenceOptions()).toEqual({ at: "best" });
    await chain.close();
  });

  it("surfaces the extrinsic hash before inclusion and keeps watching through finalization", async () => {
    const inclusionGate = Promise.withResolvers<void>();
    const onSubmitted = mock((_txHash: string): void => {});
    const onFinalized = mock((_txHash: string): void => {});
    const { result, subject } = await startTransfer({
      onSubmitted,
      onIncluded: () => inclusionGate.promise,
      onFinalized,
    });

    await Promise.resolve();
    expect(onSubmitted).toHaveBeenCalledWith("0x" + Buffer.from(blake2_256(FAKE_EXTRINSIC)).toString("hex"));

    let resolved = false;
    void result.then(() => {
      resolved = true;
    });
    subject.next({
      type: "txBestBlocksState",
      found: true,
      ok: true,
      txHash: INCLUDED_TX_HASH,
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    inclusionGate.resolve();
    expect(await result).toEqual({ status: "transferred", txHash: INCLUDED_TX_HASH });

    subject.next({ type: "finalized", ok: true, txHash: INCLUDED_TX_HASH });
    await Promise.resolve();
    expect(onFinalized).toHaveBeenCalledWith(INCLUDED_TX_HASH);
  });

  it("reports a transfer dropped from the best chain after inclusion", async () => {
    const onDropped = mock((_txHash: string, _reason: string): void => {});
    const { result, subject } = await startTransfer({ onDropped });
    subject.next({
      type: "txBestBlocksState",
      found: true,
      ok: true,
      txHash: INCLUDED_TX_HASH,
    });
    await result;

    subject.next({
      type: "txBestBlocksState",
      found: false,
      isValid: true,
      txHash: INCLUDED_TX_HASH,
    });
    await Promise.resolve();
    expect(onDropped).toHaveBeenCalledWith(
      INCLUDED_TX_HASH,
      "coin transfer dropped from the best-block chain",
    );
  });

  it("rejects the inclusion promise and fires onDropped once when a best-block drop arrives before onIncluded releases", async () => {
    const inclusionGate = Promise.withResolvers<void>();
    let onDroppedCalls = 0;
    const onDropped = mock((_txHash: string, _reason: string): void => {
      onDroppedCalls += 1;
    });
    const { result, subject } = await startTransfer({
      onDropped,
      onIncluded: () => inclusionGate.promise,
    });

    subject.next({
      type: "txBestBlocksState",
      found: true,
      ok: true,
      txHash: INCLUDED_TX_HASH,
    });
    await Promise.resolve();
    await Promise.resolve();

    subject.next({
      type: "txBestBlocksState",
      found: false,
      isValid: true,
      txHash: INCLUDED_TX_HASH,
    });
    await Promise.resolve();
    await Promise.resolve();

    inclusionGate.resolve();

    let resolved = false;
    void result.then(
      (value) => {
        resolved = true;
        throw new Error(`expected rejection, got ${JSON.stringify(value)}`);
      },
      () => {},
    );

    await expect(result).rejects.toThrow(/coin transfer dropped from the best-block chain/);
    expect(resolved).toBe(false);
    expect(onDroppedCalls).toBe(1);
    expect(onDropped).toHaveBeenCalledWith(
      INCLUDED_TX_HASH,
      "coin transfer dropped from the best-block chain",
    );
  });
});

describe("createSettlementChain — coinFinality", () => {
  const chain = () => createSettlementChain({ rpcUrl: "ws://fake", mnemonic: MNEMONIC, accountPath: ACCOUNT_PATH, coinMaximumAge: 16 });

  it("is final once the purse holds the coin, even if the payer put another coin on the source address", async () => {
    // The fake reports a coin at every address: the purse and the re-filled source.
    fakes.setCoinPresence({ instance_id: 0, value: 0, age: 1 });
    expect(await chain().coinFinality(COIN)).toBe("finalized");
  });

  it("reports a claim the purse no longer holds as reverted", async () => {
    fakes.setCoinPresence(undefined);
    expect(await chain().coinFinality(COIN)).toBe("reverted");
  });
});
