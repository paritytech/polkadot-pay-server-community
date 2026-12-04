// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech

/** Largest amount one cheque may ask for, in CASH (USD 1:1). */
export const MAX_AMOUNT = 10000;

/**
 * A payable amount in canonical wire form: digits, ".", exactly two digits, no
 * leading zeros ("12.50", "0.05"). Only {@link parseAmount} makes one.
 */
export type Amount = string & { readonly __brand: "Amount" };

export type AmountErrorReason = "format" | "zero" | "too_large";

export class AmountError extends Error {
  override readonly name = "AmountError";
  constructor(readonly reason: AmountErrorReason, readonly input: string) {
    super(`invalid amount (${reason}): ${JSON.stringify(input)}`);
  }
}

const AMOUNT_INPUT = /^(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Parse a decimal with at most two places into its canonical form. Never rounds:
 * "12.345", "1e3", " 7" and "-1" are refused, so the amount in the link is the
 * amount the merchant asked for. Rounding to cents belongs to the till, where the
 * cashier sees the result.
 */
export function parseAmount(input: string): Amount {
  const match = AMOUNT_INPUT.exec(input);
  if (!match) throw new AmountError("format", input);
  const units = BigInt(match[1] ?? "0");
  const cents = (match[2] ?? "").padEnd(2, "0");
  const total = units * 100n + BigInt(cents);
  if (total === 0n) throw new AmountError("zero", input);
  if (total > BigInt(MAX_AMOUNT) * 100n) throw new AmountError("too_large", input);
  // A brand is only ever attached here, after every check above passed.
  return `${units}.${cents}` as Amount;
}
