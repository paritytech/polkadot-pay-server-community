// SPDX-License-Identifier: GPL-3.0-or-later
import { Database } from "bun:sqlite";
import type { CoinReservationResult, PaymentRecord, PaymentStatus, PaymentStore } from "@parity/polkadot-pay-engine";

export interface SqlitePaymentStore extends PaymentStore {
  /** The connection the store works on; the webhook outbox writes its rows through it, inside the same transaction. */
  readonly database: Database;
  /**
   * Called inside the transaction that stores a payment whose status changed, with the stored record. A throw rolls the
   * change back, so a status change and its webhook row are stored together or not at all.
   */
  onStatusChange(listener: (record: PaymentRecord, previousStatus: PaymentStatus) => void): void;
  /** Records which network owns this file on first use and refuses to open it for a different one. */
  assertNetwork(network: string): void;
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
  CREATE TABLE IF NOT EXISTS store_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

export function openDatabase(path: string): Database {
  const database = new Database(path, { create: true, strict: true });
  database.run("PRAGMA busy_timeout = 5000");
  database.run("PRAGMA journal_mode = WAL");
  // FULL: a payment moves on (a coin is claimed, a webhook is sent) after its row is committed, so a commit must survive power loss.
  database.run("PRAGMA synchronous = FULL");
  return database;
}

function parseRecord(row: RecordRow | null): PaymentRecord | null {
  return row === null ? null : (JSON.parse(row.record) as PaymentRecord);
}

export function createSqliteStore(path: string): SqlitePaymentStore {
  const database = openDatabase(path);
  database.run(SCHEMA);
  let statusListener: ((record: PaymentRecord, previousStatus: PaymentStatus) => void) | null = null;

  const insertPayment = database.query(
    "INSERT INTO payments (id, topic_hex, status, created_at, version, record) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const selectById = database.query<RecordRow, [string]>("SELECT record FROM payments WHERE id = ?");
  const selectByTopic = database.query<RecordRow, [string]>("SELECT record FROM payments WHERE topic_hex = ?");
  const selectStatus = database.query<{ status: PaymentStatus }, [string]>("SELECT status FROM payments WHERE id = ?");
  const updateIfVersion = database.query(
    "UPDATE payments SET status = ?, version = ?, record = ? WHERE id = ? AND version = ?",
  );
  const selectMeta = database.query<{ value: string }, [string]>("SELECT value FROM store_meta WHERE key = ?");
  const insertMeta = database.query("INSERT INTO store_meta (key, value) VALUES (?, ?)");
  const insertCoin = database.query("INSERT OR IGNORE INTO payment_coins (coin_address, payment_id) VALUES (?, ?)");
  const selectCoinOwner = database.query<OwnerRow, [string]>(
    "SELECT coin_address, payment_id FROM payment_coins WHERE coin_address = ?",
  );
  const selectCoinsOf = database.query<{ coin_address: string }, [string]>(
    "SELECT coin_address FROM payment_coins WHERE payment_id = ?",
  );
  const deleteCoin = database.query("DELETE FROM payment_coins WHERE coin_address = ? AND payment_id = ?");

  const reserve = database.transaction((paymentId: string, addresses: readonly string[]): CoinReservationResult => {
    const heldByOtherPayments: string[] = [];
    for (const address of addresses) {
      const owner = selectCoinOwner.get(address);
      if (owner !== null && owner.payment_id !== paymentId) heldByOtherPayments.push(address);
    }
    // All or nothing: a payment that cannot have every coin takes none, so it cannot park the others behind a failure.
    if (heldByOtherPayments.length === 0) for (const address of addresses) insertCoin.run(address, paymentId);
    return { heldByOtherPayments };
  });

  const release = database.transaction((paymentId: string, kept: ReadonlySet<string>) => {
    for (const { coin_address } of selectCoinsOf.all(paymentId)) {
      if (!kept.has(coin_address)) deleteCoin.run(coin_address, paymentId);
    }
  });

  const replace = database.transaction((record: PaymentRecord, expectedVersion: number): boolean => {
    const previous = selectStatus.get(record.id);
    const next: PaymentRecord = { ...record, version: expectedVersion + 1 };
    const result = updateIfVersion.run(next.status, next.version, JSON.stringify(next), next.id, expectedVersion);
    if (result.changes !== 1) return false;
    // A failed payment gives back the coins it never claimed in the same commit, so a crash cannot leave them reserved
    // for good. The engine asks for the same release afterwards, which then finds nothing to do.
    if (next.status === "failed") release(next.id, new Set(Object.keys(next.claimTxByCoinAddress)));
    if (previous !== null && previous.status !== next.status) statusListener?.(next, previous.status);
    return true;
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
      return replace.immediate(record, expectedVersion);
    },

    async reserveCoins(paymentId, coinAddresses) {
      return reserve.immediate(paymentId, [...new Set(coinAddresses)]);
    },

    async releaseCoinsExcept(paymentId, keptCoinAddresses) {
      release.immediate(paymentId, new Set(keptCoinAddresses));
    },

    database,

    onStatusChange(listener) {
      statusListener = listener;
    },

    assertNetwork(network) {
      const recorded = selectMeta.get("network");
      if (recorded === null) insertMeta.run("network", network);
      else if (recorded.value !== network) {
        throw new Error(`${path} belongs to network ${JSON.stringify(recorded.value)} and cannot be opened for ${JSON.stringify(network)}`);
      }
    },

    close() {
      database.close();
    },
  };
}
