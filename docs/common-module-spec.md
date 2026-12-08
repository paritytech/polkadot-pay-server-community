# Polkadot Pay common module: spec (prototype)

Status: prototype on branch `proto/pay-engine`. Not audited, testnet only.

## Goal

One implementation of "take a Polkadot Pay payment" that any point of sale can use, instead of each one re-implementing the statement-store listener, key handling and coin collection.

Targets named so far:

| Point of sale | Language | How it integrates |
|---|---|---|
| Polkadot Pay server (this repo) | TypeScript, Bun, Postgres | imports the engine as a library |
| be-BOP | TypeScript, SvelteKit on Node, MongoDB | imports the engine as a library, with its own store adapter |
| Other web points of sale | TypeScript | library, or the sidecar |
| Odoo, pretix | Python | talk HTTP to the sidecar running next to them |

## Three layers

```
@parity/polkadot-pay           cheque format: link, topic, decrypt. Pure, no I/O.   (exists)
@parity/polkadot-pay-engine    payment lifecycle: create, receive, collect, settle. (new)
@parity/polkadot-pay-sidecar   the engine behind HTTP + webhooks, one SQLite file.  (new)
```

Each layer only depends on the one above it in this list. A host picks the lowest layer that fits: a TypeScript app embeds the engine; anything else runs the sidecar.

## Engine

### What the host calls

`PaymentEngine` in `modules/polkadot-pay-engine/src/types.ts`:

- `createPayment({ amount, displayName?, reference?, metadata?, expiresInSeconds?, idempotentId? })` returns a `PaymentView` with the `deeplink` to show as a QR code. Calling it again with the same `idempotentId` returns the first payment and creates nothing.
- `getPayment(id)`, `cancelPayment(id)`.
- `onEvent(listener)`: called after each state change has been stored.
- `capabilities()`: network, whether settlement is on, amount and expiry limits.
- `start()` resumes every unfinished payment found in the store, then listens. `stop()` is graceful.

### What the host provides

| Port | Purpose | Shipped implementations |
|---|---|---|
| `PaymentStore` | where payments live | memory; SQLite (in the sidecar). Hosts write their own for Postgres, MongoDB, etc. |
| `StatementSource` | statement-store subscription per topic | WebSocket JSON-RPC client |
| `SettlementChain` | read and claim coins on the People chain | polkadot-api implementation |
| `SecretBox` | encrypts private keys and coin secrets at rest | AES-GCM from a 32-byte master key |

Without a `SettlementChain` the engine is receive-only: payments stop at `received` and `capabilities().settlementEnabled` is false.

### Store contract

The engine is the only writer of its payments and one engine runs per store, so a store needs no leases or job queue.

- `replaceIfVersion(record, expectedVersion)` stores the record with `version = expectedVersion + 1` only if the stored version equals `expectedVersion`; returns false otherwise. This is the engine's only concurrency control.
- `reserveCoins(paymentId, addresses)` records that these coin addresses belong to this payment. It is idempotent for the payment's own coins and returns the addresses already held by another payment. One coin may back only one payment.
- `releaseCoinsExcept(paymentId, kept)` drops the payment's reservations except `kept`.
- `listOldestByStatus(statuses, limit)` returns oldest first.

### Lifecycle

```
pending -> received -> settling -> confirming -> settled
   |                      |            |
   +-> expired/canceled   +-> failed <-+        (confirming returns to settling if a claim left the best chain)
```

- `pending`: the link is shown. The engine listens on the payment's topic.
- `received`: a cheque opened with the payment's key, its id and amount match, and it carries at least one coin. A cheque that arrives for an expired or canceled payment within 48 hours is still accepted, so a payer who paid late does not lose the coins.
- `settling`: the engine reserves the coins, reads them on chain once, and fails the payment at once if a coin is held by another payment, malformed, repeated, in another currency, at its maximum age, or if the coins are worth less than the amount. Otherwise it claims each coin into its purse.
- `confirming`: every claim has been seen in a best block. This state normally lasts well under a second.
- `settled`: at the best block, every purse holds its coin and the value still covers the amount. Final for the engine: the payment is paid and never changes again. The record keeps its coin secrets, so an operator can still collect a claim that a reorganisation dropped later.
- `failed`: final. Coins the payment never claimed are released so the payer can use them again, and the engine forgets the payment's coin secrets: they are the payer's to spend.

Events: `payment.received`, `payment.settling`, `payment.confirming`, `payment.settled`, `payment.failed`, `payment.expired`, `payment.canceled`. A point of sale hands over goods on `payment.settled`, and may show progress on the earlier ones.

### Best block, not finality

The engine settles on the best block and does not wait for finality, so a customer at a till waits a few seconds, not half a minute. In one live payment on Paseo Next V2 the claim was in a best block about 5 seconds after the cheque arrived, and final about 26 seconds after that.

The cost: until the claim is final, a chain reorganisation can drop it. The dropped claim is still a valid transaction and can be included again, but the engine does not check that it was. When the chain reports the drop, the engine logs `settlement_claim_dropped_without_replay` and the payment stays `settled`; the engine does not claim the coin again, and a payer who kept the coin secret could move the coin first. Collecting again after a drop is not built.

## Sidecar

One process, one SQLite file, no Postgres or Redis. Single tenant: it serves one shop.

HTTP API, a subset of the Polkadot Pay server's so the existing Odoo and pretix integrations work against either:

| Route | Purpose |
|---|---|
| `POST /v1/payments` | create; honours `Idempotency-Key` |
| `GET /v1/payments/:id` | read |
| `POST /v1/payments/:id/cancel` | cancel |
| `GET /v1/account` | `server` capabilities block |
| `GET /pay/:id` | hosted page with the QR code and live status |
| `GET /healthz` | liveness and chain connection state |

Requests carry `Authorization: Bearer <API_KEY>`. Webhooks go to `WEBHOOK_URL`, signed with `WEBHOOK_SECRET` in the same `payment-processor-signature: t=<unix>,v1=<hmac-sha256 of "t.body">` header the server uses, written to an outbox table in the same SQLite transaction that stores the status change (so a crash cannot store the change and lose the webhook), then sent in the background and retried with backoff: seven attempts over about 31 hours, after which the row is marked failed. Delivery is at least once and a retried event can arrive after a later one, so receivers deduplicate on the event id and never move a payment backwards.

Configuration is environment variables only: `NETWORK`, `MASTER_KEY`, `API_KEY`, `DATABASE_PATH`, `PORT`, `WEBHOOK_URL`, `WEBHOOK_SECRET`, `OPERATOR_MNEMONIC` (optional; unset means receive-only), `SETTLEMENT_ACCOUNT_PATH`.

## Known limits of the prototype

- The first cheque that decrypts and matches the payment's id and amount wins, and receiving it destroys the payment's private key. Anyone who has seen the payment link (the QR code on the till, or the hosted page) can publish a cheque with worthless coins: the payment then fails after its claim attempts, and the real payer's cheque is never read. No money is lost, since the real coins stay with the payer, but the payment is spent. The engine does not yet check the coins on chain before it commits to a cheque.
- A coin that already sits in one of our purses counts as claimed. Within one store `reserveCoins` makes sure only one payment can use it, but the reservation lives in the store: restoring an old copy of the SQLite file, or running two stores on one mnemonic, lets the same coin back a second payment.
- A payment that is `failed` may have a claim that was broadcast and lands later. The coin then sits in our purse and the payer, who still knows its secret, has no payment for it. There is no refund path (see below).
- `settled` is not reversed: see "Best block, not finality".

## Out of scope for the prototype

- Multi-tenant accounts, API key management, dashboards: those stay in the Polkadot Pay server.
- More than one engine on the same store (high availability).
- Refunds, partial payments, currencies other than CASH.
- Publishing packages to npm.

## Open questions

See the end of the prototype write-up; they are for the product owner.
