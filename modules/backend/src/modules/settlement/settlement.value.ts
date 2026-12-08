// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech

/** Coinage stores a signed binary exponent relative to its instance's asset unit. Null when a negative exponent is not an exact number of planks. */
export function exactDenominationPlanks(assetUnit: bigint, exponent: number): bigint | null {
  const planks = assetUnit << BigInt(exponent);
  if (exponent < 0 && (planks << BigInt(-exponent)) !== assetUnit) return null;
  return planks;
}

export function denominationPlanks(assetUnit: bigint, exponent: number): bigint {
  const planks = exactDenominationPlanks(assetUnit, exponent);
  if (planks === null) throw new Error("Coin denomination cannot be represented exactly in asset planks");
  return planks;
}

export function cashCents(amount: string): bigint {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
}

export function formatPlanks(planks: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const fraction = (planks % scale).toString().padStart(decimals, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${planks / scale}.${fraction}`;
}
