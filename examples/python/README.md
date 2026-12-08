# Python point of sale demo

Standard library only. Creates a payment through the sidecar, prints the pay page and deeplink, then prints each signed webhook until the payment settles or fails.

```sh
cd modules && export MASTER_KEY=$(openssl rand -hex 32) API_KEY=demo-key WEBHOOK_SECRET=demo-secret WEBHOOK_URL=http://127.0.0.1:8800/
bun polkadot-pay-sidecar/src/main.ts
```

```sh
API_KEY=demo-key WEBHOOK_SECRET=demo-secret python3 examples/python/pos_demo.py --amount 1.00
```

```sh
curl -s http://127.0.0.1:8790/healthz
```

Run the first command in one terminal and the second, from the repository root, in another. The third checks that the sidecar is connected. Open the printed pay page, or render the deeplink as a QR code, and pay with the Polkadot app.
