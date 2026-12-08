// SPDX-License-Identifier: GPL-3.0-or-later
import type { PaymentView } from "@parity/polkadot-pay-engine";

export interface PaymentJson {
  id: string;
  object: "payment";
  status: string;
  amount: string;
  currency: "CASH";
  reference: string | null;
  metadata: Record<string, unknown>;
  display_name: string | null;
  payment_url: string;
  qr: { deeplink: string; svg: string };
  paid: { amount: string; coin_count: number } | null;
  last_error: string | null;
  created_at: string;
  expires_at: string;
  received_at: string | null;
  completed_at: string | null;
  canceled_at: string | null;
}

function isoOrNull(milliseconds: number | null): string | null {
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}

export function toPaymentJson(payment: PaymentView, baseUrl: string): PaymentJson {
  const paid =
    payment.paidAmount !== null && payment.coinCount !== null
      ? { amount: payment.paidAmount, coin_count: payment.coinCount }
      : null;
  return {
    id: payment.id,
    object: "payment",
    status: payment.status,
    amount: payment.amount,
    currency: "CASH",
    reference: payment.reference,
    metadata: payment.metadata,
    display_name: payment.displayName,
    payment_url: `${baseUrl}/pay/${payment.id}`,
    qr: { deeplink: payment.deeplink, svg: `${baseUrl}/public/payments/${payment.id}/qr.svg` },
    paid,
    last_error: payment.lastError,
    created_at: new Date(payment.createdAt).toISOString(),
    expires_at: new Date(payment.expiresAt).toISOString(),
    received_at: isoOrNull(payment.receivedAt),
    completed_at: isoOrNull(payment.completedAt),
    canceled_at: isoOrNull(payment.canceledAt),
  };
}
