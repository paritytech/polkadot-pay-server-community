# @parity/polkadot-pay

The Polkadot Pay cheque format for merchants. A merchant shows a payment link as a QR code. The Polkadot App pays it by publishing an encrypted cheque to the statement store, and the merchant opens that cheque.

The package does not need a Polkadot host. It runs in the payment server, in a product inside the Polkadot App, or in a test script.

## What it covers

| Export | Purpose |
|---|---|
| `parseAmount` | Checks an amount and returns its canonical form, such as `"12.50"`. Refuses anything else, including `"12.345"`, `"1e3"`, `"0"`, and amounts over `MAX_AMOUNT`. Never rounds. |
| `generatePaymentKeypair` | Makes the X25519 keypair for one payment. |
| `buildChequeDeeplink` | Builds `polkadotapp://pay/cheque?id=…&amount=…&key=…[&name=…]`. |
| `deriveTopic`, `topicHex` | Derives the statement-store topic the App publishes the cheque under. |
| `decryptStatementData` | Opens the statement data with the payment's private key and returns the payload: amount, timestamp, coin secret keys, and payment id. |
| `encryptPaymentData` | Builds the statement data the App would publish. Only test payers use it. |
| `encode…`, `decode…` | Encode and decode the SCALE wire types, `PaymentProcessorPaymentDataV1` and `PaymentProcessorEncryptedPayloadV1`. |

The package stops at the cheque. Each application decides how it subscribes to the statement store, where it keeps keys, how it names payments, and how it collects the coins.

## Example

```ts
import { buildChequeDeeplink, decryptStatementData, generatePaymentKeypair, topicHex } from "@parity/polkadot-pay";

const keypair = generatePaymentKeypair();
const link = buildChequeDeeplink({ id: "pay01", amount: "4.50", publicKey: keypair.publicKey, name: "Gav's Coffee" });
// Show `link` as a QR code, then watch topicHex("pay01") on the statement store.

const { payload } = decryptStatementData(keypair.privateKey, statementData);
if (payload.id === "pay01" && payload.amount === "4.50") {
	// Collect payload.coins.
}
```

## Test vectors

`vectors/v1.json` pins every byte of the format: a complete cheque with its intermediate values, statement data that must fail to open, topics, amounts, and links. Run the file in every implementation, in any language. The package exports it as `@parity/polkadot-pay/vectors/v1.json`. Change the file only when the format changes on purpose.

## Develop

```sh
bun install
bun test
bun run typecheck
bun run build
```

Bun loads `src/` directly through the `bun` export condition. Other runtimes and bundlers load `dist/`, which `bun run build` writes.
