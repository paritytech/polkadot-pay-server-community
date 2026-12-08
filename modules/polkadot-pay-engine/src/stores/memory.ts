// SPDX-License-Identifier: GPL-3.0-or-later
import type { PaymentRecord, PaymentStore } from "../types.js";

const copy = (record: PaymentRecord): PaymentRecord => structuredClone(record);

function byCreation(left: PaymentRecord, right: PaymentRecord): number {
  return left.createdAt - right.createdAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

export function createMemoryStore(): PaymentStore {
  const payments = new Map<string, PaymentRecord>();
  const paymentIdByTopic = new Map<string, string>();
  const paymentIdByCoin = new Map<string, string>();

  return {
    async insert(record) {
      if (payments.has(record.id)) throw new Error(`payment ${record.id} already exists`);
      if (paymentIdByTopic.has(record.topicHex)) throw new Error(`topic ${record.topicHex} already belongs to a payment`);
      payments.set(record.id, copy(record));
      paymentIdByTopic.set(record.topicHex, record.id);
    },

    async get(id) {
      const record = payments.get(id);
      return record ? copy(record) : null;
    },

    async findByTopic(topicHex) {
      const id = paymentIdByTopic.get(topicHex);
      const record = id === undefined ? undefined : payments.get(id);
      return record ? copy(record) : null;
    },

    async listOldestByStatus(statuses, limit) {
      return [...payments.values()]
        .filter((record) => statuses.includes(record.status))
        .sort(byCreation)
        .slice(0, limit)
        .map(copy);
    },

    async replaceIfVersion(record, expectedVersion) {
      const stored = payments.get(record.id);
      if (!stored || stored.version !== expectedVersion) return false;
      if (stored.topicHex !== record.topicHex) throw new Error(`payment ${record.id} topic cannot change`);
      payments.set(record.id, { ...copy(record), version: expectedVersion + 1 });
      return true;
    },

    async reserveCoins(paymentId, coinAddresses) {
      const addresses = [...new Set(coinAddresses)];
      const heldByOtherPayments = addresses.filter((address) => {
        const owner = paymentIdByCoin.get(address);
        return owner !== undefined && owner !== paymentId;
      });
      // All or nothing: a payment that cannot have every coin takes none, so it cannot park the others behind a failure.
      if (heldByOtherPayments.length === 0) for (const address of addresses) paymentIdByCoin.set(address, paymentId);
      return { heldByOtherPayments };
    },

    async releaseCoinsExcept(paymentId, keptCoinAddresses) {
      const kept = new Set(keptCoinAddresses);
      for (const [address, owner] of paymentIdByCoin) {
        if (owner === paymentId && !kept.has(address)) paymentIdByCoin.delete(address);
      }
    },
  };
}
