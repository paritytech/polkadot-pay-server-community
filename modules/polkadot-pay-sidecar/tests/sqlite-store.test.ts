// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSqliteStore, type SqlitePaymentStore } from "../src/sqlite-store.js";
import { removeDatabaseFiles, sampleRecord, temporaryDatabasePath } from "./support.js";

describe("sqlite payment store", () => {
  let path: string;
  let store: SqlitePaymentStore;

  beforeEach(() => {
    path = temporaryDatabasePath();
    store = createSqliteStore(path);
  });

  afterEach(() => {
    store.close();
    removeDatabaseFiles(path);
  });

  test("inserts, then finds by id and by topic", async () => {
    const record = sampleRecord({ id: "alpha" });
    await store.insert(record);

    expect(await store.get("alpha")).toEqual(record);
    expect(await store.findByTopic(record.topicHex)).toEqual(record);
    expect(await store.get("missing")).toBeNull();
    expect(await store.findByTopic("0xmissing")).toBeNull();
  });

  test("refuses a second payment with the same topic", async () => {
    const first = sampleRecord({ id: "alpha" });
    await store.insert(first);
    await expect(store.insert(sampleRecord({ id: "beta", topicHex: first.topicHex }))).rejects.toThrow();
  });

  test("replaceIfVersion stores the next version in the row and in the record", async () => {
    await store.insert(sampleRecord({ id: "alpha" }));
    const stored = await store.get("alpha");

    const replaced = await store.replaceIfVersion({ ...stored!, status: "received", receivedAt: 5 }, 0);

    expect(replaced).toBe(true);
    const after = await store.get("alpha");
    expect(after?.version).toBe(1);
    expect(after?.status).toBe("received");
    expect(await store.listOldestByStatus(["received"], 10)).toHaveLength(1);
    expect(await store.listOldestByStatus(["pending"], 10)).toHaveLength(0);
  });

  test("replaceIfVersion with a stale version returns false and leaves the row unchanged", async () => {
    await store.insert(sampleRecord({ id: "alpha" }));
    const stored = (await store.get("alpha"))!;
    await store.replaceIfVersion({ ...stored, status: "received" }, 0);
    const before = await store.get("alpha");

    const replaced = await store.replaceIfVersion({ ...stored, status: "failed", lastError: "late" }, 0);

    expect(replaced).toBe(false);
    expect(await store.get("alpha")).toEqual(before);
  });

  test("replaceIfVersion on an unknown id returns false", async () => {
    expect(await store.replaceIfVersion(sampleRecord({ id: "ghost" }), 0)).toBe(false);
  });

  test("listOldestByStatus orders by creation time and honours the limit", async () => {
    await store.insert(sampleRecord({ id: "c", createdAt: 300 }));
    await store.insert(sampleRecord({ id: "a", createdAt: 100 }));
    await store.insert(sampleRecord({ id: "b", createdAt: 200 }));
    await store.insert(sampleRecord({ id: "d", createdAt: 50, status: "settled" }));

    const oldest = await store.listOldestByStatus(["pending", "received"], 2);

    expect(oldest.map((record) => record.id)).toEqual(["a", "b"]);
    expect((await store.listOldestByStatus(["pending", "settled"], 10)).map((record) => record.id)).toEqual([
      "d",
      "a",
      "b",
      "c",
    ]);
    expect(await store.listOldestByStatus([], 10)).toEqual([]);
  });

  test("reserveCoins is idempotent for the owner and reports coins held by other payments", async () => {
    expect(await store.reserveCoins("alpha", ["coin1", "coin2"])).toEqual({ heldByOtherPayments: [] });
    expect(await store.reserveCoins("alpha", ["coin1", "coin2"])).toEqual({ heldByOtherPayments: [] });

    const contested = await store.reserveCoins("beta", ["coin2", "coin3"]);

    expect(contested).toEqual({ heldByOtherPayments: ["coin2"] });
    expect(await store.reserveCoins("alpha", ["coin1", "coin2"])).toEqual({ heldByOtherPayments: [] });
  });

  test("reserveCoins is all or nothing: a payment that cannot have every coin reserves none", async () => {
    await store.reserveCoins("alpha", ["coin1"]);

    expect(await store.reserveCoins("beta", ["coin1", "coin2"])).toEqual({ heldByOtherPayments: ["coin1"] });

    expect(await store.reserveCoins("gamma", ["coin2"])).toEqual({ heldByOtherPayments: [] });
  });

  test("a payment stored as failed gives back the coins it never claimed in the same commit", async () => {
    await store.insert(sampleRecord({ id: "alpha", status: "settling" }));
    await store.reserveCoins("alpha", ["claimed", "unclaimed"]);
    const record = (await store.get("alpha"))!;

    await store.replaceIfVersion({ ...record, status: "failed", claimTxByCoinAddress: { claimed: "0x01" } }, 0);

    expect(await store.reserveCoins("beta", ["unclaimed"])).toEqual({ heldByOtherPayments: [] });
    expect(await store.reserveCoins("beta", ["claimed"])).toEqual({ heldByOtherPayments: ["claimed"] });
  });

  test("reserveCoins tolerates a repeated address within one call", async () => {
    expect(await store.reserveCoins("alpha", ["coin1", "coin1"])).toEqual({ heldByOtherPayments: [] });
  });

  test("releaseCoinsExcept keeps the listed coins and frees the rest for other payments", async () => {
    await store.reserveCoins("alpha", ["coin1", "coin2", "coin3"]);

    await store.releaseCoinsExcept("alpha", ["coin2"]);

    expect(await store.reserveCoins("beta", ["coin1", "coin3"])).toEqual({ heldByOtherPayments: [] });
    expect(await store.reserveCoins("beta", ["coin2"])).toEqual({ heldByOtherPayments: ["coin2"] });
  });

  test("releaseCoinsExcept never touches another payment's coins", async () => {
    await store.reserveCoins("alpha", ["coin1"]);
    await store.reserveCoins("beta", ["coin2"]);

    await store.releaseCoinsExcept("alpha", []);

    expect(await store.reserveCoins("gamma", ["coin1", "coin2"])).toEqual({ heldByOtherPayments: ["coin2"] });
  });

  test("data survives close and reopen", async () => {
    const record = sampleRecord({ id: "alpha" });
    await store.insert(record);
    await store.reserveCoins("alpha", ["coin1"]);
    store.close();

    store = createSqliteStore(path);

    expect(await store.get("alpha")).toEqual(record);
    expect(await store.reserveCoins("beta", ["coin1"])).toEqual({ heldByOtherPayments: ["coin1"] });
  });

  test("tells the status listener about a stored status change, with the previous status, inside the transaction", async () => {
    const seen: { status: string; previous: string; stored: string | undefined }[] = [];
    store.onStatusChange((record, previous) => {
      const row = store.database.query<{ status: string }, [string]>("SELECT status FROM payments WHERE id = ?").get(record.id);
      seen.push({ status: record.status, previous, stored: row?.status });
    });
    await store.insert(sampleRecord({ id: "alpha" }));
    let record = (await store.get("alpha"))!;

    await store.replaceIfVersion({ ...record, status: "received" }, 0);
    record = (await store.get("alpha"))!;
    await store.replaceIfVersion({ ...record, lastError: "x" }, 1);
    await store.replaceIfVersion({ ...record, status: "failed" }, 0);

    expect(seen).toEqual([{ status: "received", previous: "pending", stored: "received" }]);
  });

  test("a throwing status listener rolls the change back", async () => {
    store.onStatusChange(() => {
      throw new Error("outbox full");
    });
    await store.insert(sampleRecord({ id: "alpha" }));
    const record = (await store.get("alpha"))!;

    await expect(store.replaceIfVersion({ ...record, status: "received" }, 0)).rejects.toThrow("outbox full");

    expect(await store.get("alpha")).toEqual(record);
    store.onStatusChange(() => {});
    expect(await store.replaceIfVersion({ ...record, status: "canceled" }, 0)).toBe(true);
  });

  test("remembers the network that owns the file and refuses another", () => {
    store.assertNetwork("paseo-next-v2");
    store.assertNetwork("paseo-next-v2");
    expect(() => store.assertNetwork("simulated")).toThrow(/belongs to network "paseo-next-v2"/);

    store.close();
    store = createSqliteStore(path);
    expect(() => store.assertNetwork("simulated")).toThrow(/belongs to network/);
    store.assertNetwork("paseo-next-v2");
  });
});
