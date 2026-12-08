# @parity/polkadot-pay-sidecar

Polkadot Pay as a local HTTP service, for point-of-sale systems that are not TypeScript (Odoo, pretix). One process, one SQLite file, one shop. It runs the [payment engine](../polkadot-pay-engine) behind a small subset of the Polkadot Pay server API and sends signed webhooks.

Prototype, testnet only, not audited.

## Run

```sh
cd modules
bun install
export MASTER_KEY=$(openssl rand -hex 32)
export API_KEY=$(openssl rand -hex 16)
bun polkadot-pay-sidecar/src/main.ts
```

Keep `MASTER_KEY`: it encrypts the payment keys and coin secrets in the SQLite file. Losing it makes unfinished payments unrecoverable.

Docker, from `modules/`: `docker build -f polkadot-pay-sidecar/Dockerfile -t polkadot-pay-sidecar .`

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `MASTER_KEY` | required | 64 hex characters (32 bytes) |
| `API_KEY` | required | Bearer token for `/v1/*` |
| `NETWORK` | `paseo-next-v2` | People chain to listen on and settle against |
| `DATABASE_PATH` | `./polkadot-pay.sqlite` | SQLite file (payments and webhook outbox) |
| `HOST` | `127.0.0.1` | Interface to bind |
| `PORT` | `8790` | Port to bind |
| `BASE_URL` | `http://localhost:<PORT>` | Public URL, used in `payment_url` and QR links |
| `SHOP_NAME` | `Polkadot Pay` | Shown on the hosted pay page and in `/v1/account` |
| `WEBHOOK_URL` | unset | Where to POST events; needs `WEBHOOK_SECRET` |
| `WEBHOOK_SECRET` | unset | Signing secret; needs `WEBHOOK_URL` |
| `OPERATOR_MNEMONIC` | unset | Enables settlement; unset means receive-only (payments stop at `received`) |
| `SETTLEMENT_ACCOUNT_PATH` | empty | Derivation path under the mnemonic |
| `SIMULATE_NETWORK` | unset | `1` runs against a simulated network, see [Simulated network](#simulated-network) |
| `SIMULATE_INCLUDE_MS` | `2500` | Simulated delay until a coin claim is included |
| `SIMULATE_FINALITY_MS` | `5000` | Simulated delay from inclusion until the claim is final |

## API

| Route | Auth | Purpose |
|---|---|---|
| `POST /v1/payments` | key | Create; honours `Idempotency-Key` |
| `GET /v1/payments/:id` | key | Read |
| `POST /v1/payments/:id/cancel` | key | Cancel a pending payment |
| `GET /v1/account` | key | Capabilities in a `server` block |
| `GET /pay/:id` | none | Hosted page: QR code, deeplink button, live status |
| `GET /public/payments/:id/qr.svg` | none | QR code |
| `GET /public/payments/:id/status` | none | `{ "status": "..." }` |
| `GET /healthz` | none | `{ "ok": true, "chain": "connected" }` |

```sh
curl -s -X POST http://127.0.0.1:8790/v1/payments \
  -H "Authorization: Bearer $API_KEY" \
  -H "Idempotency-Key: order-1042" \
  -d '{"amount": "12.50", "display_name": "Corner Cafe", "reference": "order-1042"}'
```

Show `payment_url` to the payer, or render `qr.deeplink` as a QR code yourself. Hand over the goods on `payment.settled`.

Limits match the Polkadot Pay server: `display_name` up to 120 characters, `reference` up to 500, `metadata` up to 4 KB, a request body up to 16 KB. `description` is not stored by the sidecar. The same `Idempotency-Key` always gives the same payment, also after a restart; the payment id derived from it is keyed with a secret derived from `MASTER_KEY`, so it cannot be worked out from an order number. The hosted page and the QR code are open to anyone who knows a payment id, and the payment link in them lets the holder publish a cheque for that payment.

## Webhooks

Events: `payment.received`, `payment.settling`, `payment.confirming`, `payment.settled`, `payment.failed`, `payment.expired`, `payment.canceled`. The body is `{ "id": "evt_...", "object": "event", "type": "...", "created_at": "...", "data": { "object": <payment> } }`.

Each request carries `payment-processor-event-id` and `payment-processor-signature: t=<unix seconds>,v1=<hex>`, where `v1` is HMAC-SHA256 of `"<t>.<raw body>"` keyed with `WEBHOOK_SECRET`. Reject a request whose signature does not match or whose `t` is more than a few minutes old.

```python
import hashlib, hmac, time

def verify(secret: str, raw_body: bytes, header: str) -> bool:
    parts = dict(item.split("=", 1) for item in header.split(","))
    if abs(time.time() - int(parts["t"])) > 300:
        return False
    expected = hmac.new(secret.encode(), parts["t"].encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts["v1"])
```

Answer 2xx to acknowledge. Anything else, a redirect included, is retried after 30 s, 2 min, 10 min, 1 h, 6 h and 24 h, then dropped. The same event id comes with every retry; deduplicate on it (the `id` in the body, which is covered by the signature; the event id header is not).

The delivery row is written in the same SQLite transaction that stores the payment's new status, so a status change is never stored without its webhook. Delivery is at least once. Events of one payment leave in order, but a retried event arrives after the ones that went through meanwhile: `payment.settled` can come before a retried `payment.received`. Do not set an order's state from the event that arrived last; move it forward only, and read `data.object.status` or `GET /v1/payments/:id` when in doubt.

An expired or canceled payment still accepts a cheque for 48 hours after `expires_at`, so `payment.received`, `payment.settling` and `payment.settled` can follow `payment.expired` or `payment.canceled`. A payer who paid late has paid: the sample shop follows the payment again in that case.

## Simulated network

`SIMULATE_NETWORK=1` runs the sidecar without a wallet, a chain connection or money, for demos and integration tests. `OPERATOR_MNEMONIC` and `NETWORK` are not used (a mnemonic that is set is ignored, with a warning). The engine reports its network as `simulated`, `GET /v1/account` shows `settlement_enabled: true`, and startup logs `SIMULATED NETWORK: no real chain, no real money`.

```sh
export MASTER_KEY=$(openssl rand -hex 32) API_KEY=$(openssl rand -hex 16)
SIMULATE_NETWORK=1 bun polkadot-pay-sidecar/src/main.ts
```

Real: the HTTP API, the payment state machine, the cheque and its encryption, the SQLite file, and the signed webhooks.

Simulated: the statement store (cheques are handed to the engine in memory), the coins (random secrets whose made-up values add up to the amount), and the chain (claims are included after `SIMULATE_INCLUDE_MS` and final after `SIMULATE_FINALITY_MS`). Nothing leaves the process and nothing is worth anything.

Extra routes, served only in this mode and open without a key. They also answer cross-origin requests, so any web page open in the browser of the machine that runs the sidecar can mark a pending payment as paid. Do not use this mode where real orders are taken: the sidecar warns at startup when `HOST` is not a loopback address, and it records the network in the SQLite file and refuses to open a file that was used with another one, so a simulated file cannot be mixed with a real one.

| Route | Purpose |
|---|---|
| `GET /simulate/app` | A phone-sized page standing in for the payer's Polkadot app: scan, confirm, pay |
| `GET /simulate/pending` | `{ "payments": [{ "id", "amount", "display_name", "deeplink" }] }`, unpaid payments, newest first |
| `POST /simulate/pay` | Body `{ "deeplink": "..." }`; answers `202 { "ok": true }` and publishes a real encrypted cheque for that link. `400` for a malformed link, `409` when no payment is waiting for it |

```sh
curl -s -X POST http://127.0.0.1:8790/simulate/pay -d '{"deeplink": "polkadotapp://pay/cheque?id=...&amount=12.50&key=..."}'
```

The hosted pay page, its QR code and `/simulate/app` send no `X-Frame-Options` and no `frame-ancestors` policy, so a shop page on another local origin can embed them in an iframe.
