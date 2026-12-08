// SPDX-License-Identifier: GPL-3.0-or-later
import { Database } from "bun:sqlite";
import type { CoinReservationResult, PaymentRecord, PaymentStatus, PaymentStore } from "@parity/polkadot-pay-engine";

export interface SqlitePaymentStore extends PaymentStore {
  close(): void;
}

interface RecordRow {
  record: string;
}

interface OwnerRow {
  coin_address: string;
  payment_id: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    topic_hex TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    version INTEGER NOT NULL,
    record TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS payments_status_created_at ON payments (status, created_at);
  CREATE TABLE IF NOT EXISTS payment_coins (
    coin_address TEXT PRIMARY KEY,
    payment_id TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS payment_coins_payment_id ON payment_coins (payment_id);
`;

export function openDatabase(path: string): Database {
  const database = new Database(path, { create: true, strict: true });
  database.run("PRAGMA journal_mode = WAL");
  database.run("PRAGMA busy_timeout = 5000");
  database.run("PRAGMA synchronous = NORMAL");
  return database;
}

function parseRecord(row: RecordRow | null): PaymentRecord | null {
  return row === null ? null : (JSON.parse(row.record) as PaymentRecord);
}

export function createSqliteStore(path: string): SqlitePaymentStore {
  const database = openDatabase(path);
  database.run(SCHEMA);

  const insertPayment = database.query(
    "INSERT INTO payments (id, topic_hex, status, created_at, version, record) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const selectById = database.query<RecordRow, [string]>("SELECT record FROM payments WHERE id = ?");
  const selectByTopic = database.query<RecordRow, [string]>("SELECT record FROM payments WHERE topic_hex = ?");
  const updateIfVersion = database.query(
    "UPDATE payments SET status = ?, version = ?, record = ? WHERE id = ? AND version = ?",
  );
  const insertCoin = database.query("INSERT OR IGNORE INTO payment_coins (coin_address, payment_id) VALUES (?, ?)");
  const selectCoinOwner = database.query<OwnerRow, [string]>(
    "SELECT coin_address, payment_id FROM payment_coins WHERE coin_address = ?",
  );
  const selectCoinsOf = database.query<{ coin_address: string }, [string]>(
    "SELECT coin_address FROM payment_coins WHERE payment_id = ?",
  );
  const deleteCoin = database.query("DELETE FROM payment_coins WHERE coin_address = ? AND payment_id = ?");

  const reserve = database.transaction((paymentId: string, addresses: readonly string[]): CoinReservationResult => {
    for (const address of addresses) insertCoin.run(address, paymentId);
    const heldByOtherPayments: string[] = [];
    for (const address of addresses) {
      const owner = selectCoinOwner.get(address);
      if (owner !== null && owner.payment_id !== paymentId) heldByOtherPayments.push(address);
    }
    return { heldByOtherPayments };
  });

  const release = database.transaction((paymentId: string, kept: ReadonlySet<string>) => {
    for (const { coin_address } of selectCoinsOf.all(paymentId)) {
      if (!kept.has(coin_address)) deleteCoin.run(coin_address, paymentId);
    }
  });

  return {
    async insert(record) {
      insertPayment.run(record.id, record.topicHex, record.status, record.createdAt, record.version, JSON.stringify(record));
    },

    async get(id) {
      return parseRecord(selectById.get(id));
    },

    async findByTopic(topicHex) {
      return parseRecord(selectByTopic.get(topicHex));
    },

    async listOldestByStatus(statuses: readonly PaymentStatus[], limit: number) {
      if (statuses.length === 0) return [];
      const placeholders = statuses.map(() => "?").join(", ");
      const rows = database
        .query<RecordRow, (string | number)[]>(
          `SELECT record FROM payments WHERE status IN (${placeholders}) ORDER BY created_at ASC, id ASC LIMIT ?`,
        )
        .all(...statuses, limit);
      return rows.map((row) => JSON.parse(row.record) as PaymentRecord);
    },

    async replaceIfVersion(record, expectedVersion) {
      const next: PaymentRecord = { ...record, version: expectedVersion + 1 };
      const result = updateIfVersion.run(next.status, next.version, JSON.stringify(next), next.id, expectedVersion);
      return result.changes === 1;
    },

    async reserveCoins(paymentId, coinAddresses) {
      return reserve(paymentId, [...new Set(coinAddresses)]);
    },

    async releaseCoinsExcept(paymentId, keptCoinAddresses) {
      release(paymentId, new Set(keptCoinAddresses));
    },

    close() {
      database.close();
    },
  };
}
