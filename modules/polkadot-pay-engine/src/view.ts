// SPDX-License-Identifier: GPL-3.0-or-later
import type { PaymentRecord, PaymentView } from "./types.js";

export function toPaymentView(record: PaymentRecord): PaymentView {
  return {
    id: record.id,
    status: record.status,
    amount: record.amount,
    displayName: record.displayName,
    reference: record.reference,
    metadata: structuredClone(record.metadata),
    deeplink: record.deeplink,
    paidAmount: record.paidAmount,
    coinCount: record.coinCount,
    lastError: record.lastError,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    receivedAt: record.receivedAt,
    completedAt: record.completedAt,
    canceledAt: record.canceledAt,
  };
}
