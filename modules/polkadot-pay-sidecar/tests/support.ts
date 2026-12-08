// SPDX-License-Identifier: GPL-3.0-or-later
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaymentRecord, PaymentView } from "@parity/polkadot-pay-engine";

export function temporaryDatabasePath(): string {
  return join(tmpdir(), `polkadot-pay-sidecar-${randomBytes(8).toString("hex")}.sqlite`);
}

export function removeDatabaseFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

export function sampleRecord(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  const id = overrides.id ?? randomBytes(8).toString("hex");
  return {
    id,
    status: "pending",
    amount: "12.50",
    displayName: "Corner Cafe",
    reference: "order-1",
    metadata: { table: 4 },
    topicHex: `0x${id.padEnd(64, "0")}`,
    deeplink: `polkadotapp://pay/cheque?id=${id}&amount=12.50`,
    publicKeyHex: "00".repeat(32),
    privateKeySealed: null,
    coinSecretsSealed: null,
    coinCount: null,
    paidAmount: null,
    claimTxByCoinAddress: {},
    claimAttempts: 0,
    lastError: null,
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_900_000,
    receivedAt: null,
    completedAt: null,
    canceledAt: null,
    version: 0,
    ...overrides,
  };
}

export function sampleView(overrides: Partial<PaymentView> = {}): PaymentView {
  return {
    id: "abc123",
    status: "pending",
    amount: "12.50",
    displayName: "Corner Cafe",
    reference: "order-1",
    metadata: { table: 4 },
    deeplink: "polkadotapp://pay/cheque?id=abc123&amount=12.50&key=AAAA",
    paidAmount: null,
    coinCount: null,
    lastError: null,
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_900_000,
    receivedAt: null,
    completedAt: null,
    canceledAt: null,
    ...overrides,
  };
}
