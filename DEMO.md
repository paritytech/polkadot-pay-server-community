# Polkadot Pay common module: demo

A prototype of one payment module that different points of sale can share, with a sample shop that takes a payment end to end. Prototype only: not audited, test networks only.

![Demo Coffee menu with an order in progress](docs/demo/shop-menu.png)

## What is in here

| Path | What it is |
|---|---|
| `modules/polkadot-pay` | The cheque format: payment link, topic, decryption |
| `modules/polkadot-pay-engine` | The payment engine: create, receive, collect, settle. A TypeScript point of sale embeds it |
| `modules/polkadot-pay-sidecar` | The engine behind HTTP and signed webhooks, with one SQLite file. For points of sale that are not TypeScript |
| `examples/sample-store` | Demo Coffee, a Python shop that uses the sidecar |
| `examples/python`, `examples/embed` | A minimal Python client and an in-process TypeScript example |
| `modules/backend` | The Polkadot Pay server, here importing its chain and statement code from the engine |
| `docs/common-module-spec.md` | The spec |

## See it

`docs/demo/sample-store-e2e-simulated.mp4` is a 43 second recording of a customer ordering and paying. In that recording the payer's app and the chain are simulated; the shop, the sidecar API, the engine, the cheque encryption and the webhooks are real.

## Run it with the simulated payer

Needs Bun and Python 3. From `modules/`:

```sh
bun install
export MASTER_KEY=$(openssl rand -hex 32)
export API_KEY=$(openssl rand -hex 16)
export WEBHOOK_SECRET=$(openssl rand -hex 16)
SIMULATE_NETWORK=1 PORT=8790 WEBHOOK_URL=http://localhost:8800/webhooks/polkadot-pay bun polkadot-pay-sidecar/src/main.ts
```

In a second terminal, from the repository root, with the same `API_KEY` and `WEBHOOK_SECRET`:

```sh
SIDECAR_API_KEY=$API_KEY WEBHOOK_SECRET=$WEBHOOK_SECRET SIDECAR_URL=http://localhost:8790 SIMULATED_APP=1 PORT=8800 python3 examples/sample-store/store.py
```

Open `http://localhost:8800/demo`.

## Run it with a real phone

Start the sidecar without `SIMULATE_NETWORK` and with `NETWORK=paseo-next-v2` and an `OPERATOR_MNEMONIC`, start the shop without `SIMULATED_APP`, open `http://localhost:8800/`, check out, and scan the QR code with the Polkadot App on Paseo Next V2. The coins are collected into accounts derived from the operator mnemonic. See `modules/polkadot-pay-sidecar/README.md` for every setting.

## Tests

```sh
cd modules/polkadot-pay-engine && bun test
cd modules/polkadot-pay-sidecar && bun test
python3 examples/sample-store/selfcheck.py
```
