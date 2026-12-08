# Demo Coffee: sample shop

A small web shop written in plain Python 3 (standard library only) that shows how a point of sale that is not TypeScript takes a Polkadot Pay payment through the [sidecar](../../modules/polkadot-pay-sidecar).

What it shows:

- The shop creates a payment with `POST /v1/payments` (Bearer API key, `Idempotency-Key` set to the order id, `reference` set to the order id).
- The customer sees the sidecar's QR code and scans it with the Polkadot App.
- The order only changes state from signed webhooks (`payment.received`, `payment.settling`, `payment.confirming`, `payment.settled`, `payment.failed`, `payment.expired`, `payment.canceled`). The shop never polls the sidecar. The order page polls the shop's own `/order/<id>/status`.
- The webhook handler verifies `payment-processor-signature` (HMAC-SHA256 over `<t>.<raw body>`, constant-time comparison, five minute tolerance), deduplicates on the event id, and checks that the event's payment id and amount are the order's before it believes it.
- Events can arrive late and out of order, so an order only moves forward. A payment that expired can still be paid for 48 hours: when `payment.received` or `payment.settled` follows `payment.expired`, the shop follows the payment again instead of staying on "failed".

Orders and carts live in memory and are lost on restart. This is a demo, not a production shop.

## Run

Start the sidecar with a webhook URL that points at the shop. With the simulated payer and chain (no real phone or network needed), from `modules/`:

```sh
export MASTER_KEY=$(openssl rand -hex 32)
export API_KEY=$(openssl rand -hex 16)
export WEBHOOK_SECRET=$(openssl rand -hex 16)
SIMULATE_NETWORK=1 PORT=8790 \
  WEBHOOK_URL=http://localhost:8800/webhooks/polkadot-pay \
  bun polkadot-pay-sidecar/src/main.ts
```

In a second terminal, from the repository root, with the same `API_KEY` and `WEBHOOK_SECRET`:

```sh
SIDECAR_API_KEY=$API_KEY WEBHOOK_SECRET=$WEBHOOK_SECRET \
  SIDECAR_URL=http://localhost:8790 SIMULATED_APP=1 PORT=8800 \
  python3 examples/sample-store/store.py
```

Open `http://localhost:8800/demo`: the shop on the left, the simulated Polkadot App on the right. Add items, press Checkout, enter a name, place the order, then pay the pending payment in the phone. The order page steps through the payment and ends on a confirmation.

`http://localhost:8800/` is the shop alone. Without `SIMULATED_APP=1`, `/demo` shows the shop and a note to scan the QR code with a real phone, which needs a sidecar running against a real network.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `SIDECAR_API_KEY` | required | The sidecar's `API_KEY` |
| `WEBHOOK_SECRET` | required | The sidecar's `WEBHOOK_SECRET` |
| `SIDECAR_URL` | `http://localhost:8790` | Where the sidecar listens. The browser loads the QR image and the simulated phone from here |
| `PORT` | `8800` | Port of the shop |
| `PRICE_DIVISOR` | `1` | Divides every price, for testing with a small balance. `100` turns 2.50 into 0.02 |
| `SIMULATED_APP` | unset | `1` shows the sidecar's simulated phone in `/demo` |

## Self-check

`selfcheck.py` starts the shop against a throwaway fake sidecar and exercises checkout, signed webhooks, bad signatures, replays and the error page. It exits non-zero on failure.

```sh
python3 examples/sample-store/selfcheck.py
```

## Look and assets

The shop is one Python file with inline CSS. Product and hero photos are in `static/` and are listed in `CREDITS.md`. The pages load the Fraunces and Figtree fonts from Google Fonts and fall back to local serif and sans-serif fonts when offline.
