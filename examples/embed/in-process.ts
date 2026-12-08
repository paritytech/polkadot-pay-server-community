// SPDX-License-Identifier: GPL-3.0-or-later
import {
  createPaymentEngine,
  createSecretBox,
  createSettlementChain,
  createWsStatementSource,
  PEOPLE_NETWORKS,
} from "@parity/polkadot-pay-engine";
import { createMemoryStore } from "@parity/polkadot-pay-engine/memory";

const networkName = "paseo-next-v2";
const network = PEOPLE_NETWORKS[networkName];
if (network === undefined) throw new Error(`unknown network ${networkName}`);

const mnemonic = process.env.OPERATOR_MNEMONIC;
const engine = createPaymentEngine({
  network: networkName,
  store: createMemoryStore(),
  statements: createWsStatementSource({ url: network.peopleRpcUrl }),
  secrets: createSecretBox(crypto.getRandomValues(new Uint8Array(32))),
  chain: mnemonic
    ? createSettlementChain({
        rpcUrl: network.peopleRpcUrl,
        mnemonic,
        accountPath: "",
        coinMaximumAge: network.coinMaximumAge,
      })
    : undefined,
});

const finished = new Promise<void>((resolve) => {
  engine.onEvent(({ type, payment }) => {
    console.log(type, payment.id, payment.status);
    const handOverGoods = engine.capabilities().settlementEnabled ? "payment.settled" : "payment.received";
    if (type === handOverGoods || type === "payment.failed") resolve();
  });
});

await engine.start();
const payment = await engine.createPayment({ amount: "1.00", displayName: "Demo shop", reference: "order-1" });
console.log("show this link as a QR code:", payment.deeplink);

await finished;
await engine.stop();
