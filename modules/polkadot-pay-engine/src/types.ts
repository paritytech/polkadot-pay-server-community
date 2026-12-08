// SPDX-License-Identifier: GPL-3.0-or-later
export type PaymentStatus =
  | "pending"
  | "received"
  | "settling"
  | "confirming"
  | "settled"
  | "expired"
  | "canceled"
  | "failed";

export const FINAL_STATUSES: readonly PaymentStatus[] = ["settled", "failed"];

export interface PaymentRecord {
  id: string;
  status: PaymentStatus;
  amount: string;
  displayName: string | null;
  reference: string | null;
  metadata: Record<string, unknown>;
  topicHex: string;
  deeplink: string;
  publicKeyHex: string;
  privateKeySealed: string | null;
  coinSecretsSealed: string | null;
  coinCount: number | null;
  paidAmount: string | null;
  claimTxByCoinAddress: Record<string, string>;
  claimAttempts: number;
  lastError: string | null;
  createdAt: number;
  expiresAt: number;
  receivedAt: number | null;
  completedAt: number | null;
  canceledAt: number | null;
  version: number;
}

export interface CoinReservationResult {
  heldByOtherPayments: string[];
}

export interface PaymentStore {
  insert(record: PaymentRecord): Promise<void>;
  get(id: string): Promise<PaymentRecord | null>;
  findByTopic(topicHex: string): Promise<PaymentRecord | null>;
  listOldestByStatus(statuses: readonly PaymentStatus[], limit: number): Promise<PaymentRecord[]>;
  replaceIfVersion(record: PaymentRecord, expectedVersion: number): Promise<boolean>;
  reserveCoins(paymentId: string, coinAddresses: readonly string[]): Promise<CoinReservationResult>;
  releaseCoinsExcept(paymentId: string, keptCoinAddresses: readonly string[]): Promise<void>;
}

export interface StatementSource {
  start(): void;
  stop(): void;
  subscribe(topicHex: string, onHexStatements: (hexStatements: string[]) => void): void;
  unsubscribe(topicHex: string): void;
}

export interface SecretBox {
  seal(plain: Uint8Array): string;
  open(sealed: string): Uint8Array;
}

export type PaymentEventType =
  | "payment.received"
  | "payment.settling"
  | "payment.confirming"
  | "payment.settled"
  | "payment.failed"
  | "payment.expired"
  | "payment.canceled";

export interface PaymentEvent {
  type: PaymentEventType;
  payment: PaymentView;
  at: number;
}

export interface PaymentView {
  id: string;
  status: PaymentStatus;
  amount: string;
  displayName: string | null;
  reference: string | null;
  metadata: Record<string, unknown>;
  deeplink: string;
  paidAmount: string | null;
  coinCount: number | null;
  lastError: string | null;
  createdAt: number;
  expiresAt: number;
  receivedAt: number | null;
  completedAt: number | null;
  canceledAt: number | null;
}

export const DEFAULT_EXPIRES_IN_SECONDS = 900;
export const MIN_EXPIRES_IN_SECONDS = 60;
export const MAX_EXPIRES_IN_SECONDS = 86_400;

export interface CreatePaymentInput {
  amount: string;
  displayName?: string;
  reference?: string;
  metadata?: Record<string, unknown>;
  expiresInSeconds?: number;
  idempotentId?: string;
}

export interface EngineLogger {
  debug(fields: Record<string, unknown>): void;
  info(fields: Record<string, unknown>): void;
  warn(fields: Record<string, unknown>): void;
  error(fields: Record<string, unknown>): void;
}

export interface EngineCapabilities {
  network: string;
  settlementEnabled: boolean;
  maxAmount: string;
  minExpiresInSeconds: number;
  maxExpiresInSeconds: number;
}

export interface PaymentEngine {
  start(): Promise<void>;
  stop(): Promise<void>;
  createPayment(input: CreatePaymentInput): Promise<PaymentView>;
  getPayment(id: string): Promise<PaymentView | null>;
  cancelPayment(id: string): Promise<PaymentView | null>;
  onEvent(listener: (event: PaymentEvent) => void | Promise<void>): () => void;
  capabilities(): EngineCapabilities;
}

export interface EngineTimings {
  sweepIntervalMs: number;
  settlementPollMs: number;
  finalityPollMs: number;
  claimRetryBaseMs: number;
  coinDetectWindowMs: number;
  coinDetectPollMs: number;
}
