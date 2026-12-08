// SPDX-License-Identifier: GPL-3.0-or-later
export type PaymentInputErrorCode =
  | "invalid_amount"
  | "amount_too_large"
  | "invalid_expires_in"
  | "invalid_idempotent_id"
  | "idempotency_conflict"
  | "payment_not_cancelable";

export class PaymentInputError extends Error {
  override readonly name = "PaymentInputError";
  constructor(
    readonly code: PaymentInputErrorCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}
