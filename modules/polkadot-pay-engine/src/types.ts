// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * The contract of the payment engine: what a point of sale calls, and the three
 * things the engine needs from its host (a store, a statement source, a chain).
 * Everything here is runtime-neutral: no Bun, Node or database types.
 */

export type PaymentStatus =
  | "pending" // link shown, nothing received
  | "received" // a valid cheque arrived; coins not yet collected
  | "settling" // collecting the coins
  | "confirming" // every coin is in a best block; waiting for finality
  | "settled" // every coin is ours at the finalized head. Final.
  | "expired"
  | "canceled"
  | "failed"; // the cheque could not be collected. Final.

export const FINAL_STATUSES: readonly PaymentStatus[] = ["settled", "failed"];

/** One payment, as the engine stores it. Stores persist this object whole. */
export interface PaymentRecord {
  id: string;
  status: PaymentStatus;
  /** Canonical decimal string, e.g. "12.50". */
  amount: string;
  /** Shown to the payer in the Polkadot App. */
  displayName: string | null;
  /** The host's own order or invoice id. Opaque to the engine. */
  reference: string | null;
  /** Opaque host data, returned unchanged. */
  metadata: Record<string, unknown>;
  topicHex: string;
  deeplink: string;
  publicKeyHex: string;
  /** Sealed X25519 private key; dropped once the cheque is opened or the late window passes. */
  privateKeySealed: string | null;
  /** Sealed coin secrets (64 bytes each, concatenated); set when the cheque arrives. */
  coinsSealed: string | null;
  coinCount: number | null;
  paidAmount: string | null;
  /** coin address -> claim transaction hash, or a marker when the purse already held it. */
  includedCoins: Record<string, string>;
  claimAttempts: number;
  lastError: string | null;
  createdAt: number;
  expiresAt: number;
  receivedAt: number | null;
  completedAt: number | null;
  canceledAt: number | null;
  /** Bumped by the store on every successful update; the engine's optimistic lock. */
  version: number;
}

/**
 * Where payments live. The engine is the only writer for the payments it owns,
 * and runs one engine per store, so an adapter needs no leases or queues: just
 * these calls. Implementations: memory (tests), SQLite (sidecar), and whatever
 * the host application already uses (Postgres, MongoDB, the Odoo ORM...).
 */
export interface PaymentStore {
  insert(record: PaymentRecord): Promise<void>;
  get(id: string): Promise<PaymentRecord | null>;
  findByTopic(topicHex: string): Promise<PaymentRecord | null>;
  /** Payments in any of the given statuses, oldest first. */
  listByStatus(statuses: readonly PaymentStatus[], limit: number): Promise<PaymentRecord[]>;
  /**
   * Replaces the record if its stored version still equals `expectedVersion`,
   * storing `version = expectedVersion + 1`. False when someone else got there first.
   */
  update(record: PaymentRecord, expectedVersion: number): Promise<boolean>;
  /**
   * One coin may back only one payment. Reserves every address for the payment
   * (idempotent for its own coins) and returns the addresses another payment holds.
   */
  reserveCoins(paymentId: string, coinAddresses: readonly string[]): Promise<string[]>;
  /** Releases the payment's reservations except the addresses in `keep`. */
  releaseCoins(paymentId: string, keep: readonly string[]): Promise<void>;
}

/** Statement-store subscription for one topic. The WebSocket implementation ships with the engine. */
export interface StatementSource {
  start(): void;
  stop(): void;
  /** Calls `onStatements` with hex-encoded statements published under the topic. */
  subscribe(topicHex: string, onStatements: (statements: string[]) => void): void;
  unsubscribe(topicHex: string): void;
}

/** Encrypts secrets at rest (payment private keys, coin secrets). */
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

/** What a point of sale sees. Never contains keys or coin secrets. */
export interface PaymentView {
  id: string;
  status: PaymentStatus;
  amount: string;
  displayName: string | null;
  reference: string | null;
  metadata: Record<string, unknown>;
  /** `polkadotapp://pay/cheque?...`; show it as a QR code. */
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

export interface CreatePaymentInput {
  /** Decimal string with at most two decimals, e.g. "4.50". */
  amount: string;
  displayName?: string;
  reference?: string;
  metadata?: Record<string, unknown>;
  /** Seconds until the link expires. Default 900, allowed 60..86400. */
  expiresIn?: number;
  /** Host-chosen id (alphanumeric); generated when omitted. Creating the same id twice returns the first payment. */
  id?: string;
}

export interface EngineLogger {
  debug(fields: Record<string, unknown>): void;
  info(fields: Record<string, unknown>): void;
  warn(fields: Record<string, unknown>): void;
  error(fields: Record<string, unknown>): void;
}

export interface EngineCapabilities {
  network: string;
  /** False when no settlement chain was given: payments stop at `received`. */
  settlementEnabled: boolean;
  maxAmount: string;
  minExpiresIn: number;
  maxExpiresIn: number;
}

/** The whole surface a point of sale integrates against. */
export interface PaymentEngine {
  /** Resumes every unfinished payment found in the store, then starts listening. */
  start(): Promise<void>;
  stop(): Promise<void>;
  createPayment(input: CreatePaymentInput): Promise<PaymentView>;
  getPayment(id: string): Promise<PaymentView | null>;
  /** Cancels a pending payment. A cheque that still arrives within the late window is collected, not lost. */
  cancelPayment(id: string): Promise<PaymentView | null>;
  /** Called after each state change is stored. Returns a function that removes the listener. */
  onEvent(listener: (event: PaymentEvent) => void | Promise<void>): () => void;
  capabilities(): EngineCapabilities;
}
