// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { expect, it } from "bun:test";
import { denominationPlanks, exactDenominationPlanks, formatPlanks } from "../src/modules/settlement/settlement.value";

it.each([
  [[8, 7, 5, 6, 5, 9, 9, 6], 16_000_000n, "16.00"],
  [[8, 9, 5], 8_000_000n, "8.00"],
] as const)("values the verified Paseo Next V2 payment %j", (exponents, expected, cash) => {
  const planks = exponents.reduce((sum, exponent) => sum + denominationPlanks(10_000n, exponent), 0n);
  expect(planks).toBe(expected);
  expect(formatPlanks(planks, 6)).toBe(cash);
});

it("converts negative exponents without rounding away fractional cents", () => {
  expect(formatPlanks(denominationPlanks(10_000n, -4), 6)).toBe("0.000625");
  expect(() => denominationPlanks(10_000n, -5)).toThrow("cannot be represented exactly");
});

it("reports an inexact negative exponent as null instead of throwing", () => {
  expect(exactDenominationPlanks(10_000n, -4)).toBe(625n);
  expect(exactDenominationPlanks(10_000n, -5)).toBeNull();
  expect(exactDenominationPlanks(10_000n, 3)).toBe(80_000n);
});
