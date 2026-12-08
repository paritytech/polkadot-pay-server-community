// SPDX-License-Identifier: GPL-3.0-or-later
import { CodecError, decryptStatementData, EciesError, type PaymentProcessorPaymentDataV1 } from "@parity/polkadot-pay";

import { extractStatementData } from "./statements/statement.js";
import type { EngineLogger, PaymentRecord, PaymentStatus } from "./types.js";

export const LATE_CHEQUE_WINDOW_MS = 48 * 60 * 60 * 1000;

const LISTENING_STATUSES: readonly PaymentStatus[] = ["pending", "expired", "canceled"];

export function acceptsCheques(record: PaymentRecord, now: number): boolean {
  if (record.privateKeySealed === null || !LISTENING_STATUSES.includes(record.status)) return false;
  // A pending payment is not exempt: after a long stop it may be overdue past the window before the sweep expires it.
  return now < record.expiresAt + LATE_CHEQUE_WINDOW_MS;
}

function openStatement(record: PaymentRecord, privateKey: Uint8Array, hexStatement: string, log: EngineLogger): PaymentProcessorPaymentDataV1 | null {
  const data = extractStatementData(hexStatement);
  if (!data) {
    log.debug({ event: "statement_malformed", paymentId: record.id });
    return null;
  }
  let payload: PaymentProcessorPaymentDataV1;
  try {
    payload = decryptStatementData(privateKey, data).payload;
  } catch (err) {
    const fields = { event: "statement_undecryptable", paymentId: record.id, err };
    if (err instanceof CodecError || err instanceof EciesError) log.debug(fields);
    else log.warn(fields);
    return null;
  }
  if (payload.id !== record.id) {
    log.debug({ event: "statement_for_other_payment", paymentId: record.id });
    return null;
  }
  if (payload.amount !== record.amount) {
    log.warn({ event: "statement_amount_mismatch", paymentId: record.id, amount: payload.amount, expected: record.amount });
    return null;
  }
  if (payload.coins.length < 1) {
    log.warn({ event: "statement_without_coins", paymentId: record.id });
    return null;
  }
  return payload;
}

export function findCheque(
  record: PaymentRecord,
  privateKey: Uint8Array,
  hexStatements: readonly string[],
  log: EngineLogger,
): PaymentProcessorPaymentDataV1 | null {
  for (const hexStatement of hexStatements) {
    const payload = openStatement(record, privateKey, hexStatement, log);
    if (payload) return payload;
  }
  return null;
}
