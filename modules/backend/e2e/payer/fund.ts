// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * Operator side of the e2e loop: moves coins of settled payments out of their settlement
 * purses into the payer's empty wallet slots, so test payments recycle the same money.
 * Coins without enough transfers left for another payment are skipped and reported.
 * Runs with the processor's environment (DATABASE_URL, MASTER_KEY, OPERATOR_MNEMONIC, …):
 *
 *   PAYER_WALLET_ADDRESSES=<addr,addr,…> bun e2e/payer/fund.ts [max-coins]
 *
 * Take the addresses from `bun e2e/payer/pay.ts wallet` (`emptySlots`). Test networks only.
 */
import { sr25519CreateDerive } from "@polkadot-labs/hdkd";
import { entropyToMiniSecret, mnemonicToEntropy, sr25519, ss58Address } from "@polkadot-labs/hdkd-helpers";

import { openDatabase } from "../../src/db/client.ts";
import { config } from "../../src/env.ts";
import { splitSealedCoins } from "../../src/modules/settlement/settlement.coins.ts";
import { coinSecretToEd25519Bytes, pursePath } from "../../src/modules/settlement/settlement.chain.ts";
import { MAXIMUM_COIN_AGE, PeopleChain } from "./lib.ts";

const destinations = (process.env.PAYER_WALLET_ADDRESSES ?? "").split(",").map((value) => value.trim()).filter(Boolean);
if (destinations.length === 0) throw new Error("PAYER_WALLET_ADDRESSES is required");
if (!config.operatorMnemonic) throw new Error("OPERATOR_MNEMONIC is required");
const limit = Math.min(Number(process.argv[2] ?? destinations.length), destinations.length);

const derive = sr25519CreateDerive(entropyToMiniSecret(mnemonicToEntropy(config.operatorMnemonic)));
const db = await openDatabase();
const chain = new PeopleChain(config.peopleRpcUrl);
try {
  const payments = await db.query<{ id: string; coins_enc: string }>(
    `SELECT id, coins_enc FROM payments WHERE status = 'settled' AND coins_enc IS NOT NULL ORDER BY completed_at DESC`,
  );
  const moved: { payment: string; from: string; to: string; txHash: string }[] = [];
  const skippedTooOld: { payment: string; from: string; age: number }[] = [];
  for (const payment of payments) {
    for (const coin of splitSealedCoins(payment.coins_enc)) {
      if (moved.length >= limit) break;
      const purse = derive(pursePath(config.settlement.accountPath, sr25519.getPublicKey(coinSecretToEd25519Bytes(coin))));
      const from = ss58Address(purse.publicKey);
      const purseCoin = await chain.coinAt(from);
      if (!purseCoin) continue;
      // After recycling, leave two transfers for the payer and server.
      if (purseCoin.age + 2 >= MAXIMUM_COIN_AGE) {
        skippedTooOld.push({ payment: payment.id, from, age: purseCoin.age });
        continue;
      }
      const to = destinations[moved.length]!;
      moved.push({ payment: payment.id, from, to, txHash: await chain.transferCoin(purse, to) });
    }
  }
  console.log(JSON.stringify({ moved, skippedTooOld }, null, 2));
} finally {
  chain.destroy();
  await db.close();
}
