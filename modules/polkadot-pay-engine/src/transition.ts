// SPDX-License-Identifier: GPL-3.0-or-later
import { FINAL_STATUSES, type PaymentRecord, type PaymentStore } from "./types.js";

const MAX_VERSION_CONFLICTS = 50;

export type Decide = (current: PaymentRecord) => PaymentRecord | null;

export interface Transition {
  before: PaymentRecord;
  after: PaymentRecord;
}

export async function transitionPayment(store: PaymentStore, paymentId: string, decide: Decide): Promise<Transition | null> {
  for (let conflicts = 0; conflicts < MAX_VERSION_CONFLICTS; conflicts += 1) {
    const before = await store.get(paymentId);
    if (!before || FINAL_STATUSES.includes(before.status)) return null;
    const decided = decide(structuredClone(before));
    if (!decided) return null;
    const after = { ...decided, id: before.id, topicHex: before.topicHex, createdAt: before.createdAt, version: before.version + 1 };
    if (await store.replaceIfVersion(after, before.version)) return { before, after };
  }
  throw new Error(`payment ${paymentId} kept changing under ${MAX_VERSION_CONFLICTS} consecutive writes`);
}
