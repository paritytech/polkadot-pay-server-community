// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * Scripted payer for end-to-end tests (Paseo Next V2).
 *
 *   bun e2e/payer/pay.ts wallet          # wallet coins, and empty slot addresses to fund
 *   bun e2e/payer/pay.ts pay '<link>'    # pay a polkadotapp://pay/cheque link
 *
 * Environment:
 *   PAYER_MNEMONIC      wallet whose coins live at //payer//coin//<slot> (test networks only)
 *   STATEMENT_MNEMONIC  a registered person whose identity account holds a Statement Store
 *                       allowance for the current period (`truapi-host alloc-check --submit`)
 *   STATEMENT_PRODUCT   identity product of that account; `peopl.paseo` (current Apps, default)
 *                       or `uid.paseo` (identities registered before the rename)
 */
import { ss58Address } from "@polkadot-labs/hdkd-helpers";

import {
  COINAGE_INSTANCE,
  PEOPLE_RPC_URL,
  PeopleChain,
  WALLET_SLOTS,
  coinCents,
  coinSecretAddress,
  encryptPayment,
  parseCheque,
  paymentTopic,
  productAccountKeypair,
  randomCoinSecret,
  selectCoins,
  signedStatement,
  submitStatement,
  walletKeypair,
} from "./lib.ts";

const env = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const dollars = (cents: bigint): string => `$${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;

async function walletCoins(chain: PeopleChain, mnemonic: string) {
  const slots = await Promise.all(
    Array.from({ length: WALLET_SLOTS }, async (_, slot) => {
      const keypair = walletKeypair(mnemonic, slot);
      const address = ss58Address(keypair.publicKey);
      return { slot, keypair, address, coin: await chain.coinAt(address) };
    }),
  );
  const coins = slots.flatMap((entry) =>
    entry.coin && entry.coin.instance === COINAGE_INSTANCE ? [{ ...entry, cents: coinCents(entry.coin.exponent) }] : [],
  );
  return { coins, empty: slots.filter((entry) => !entry.coin).map((entry) => entry.address) };
}

async function showWallet(): Promise<void> {
  const chain = new PeopleChain();
  try {
    const { coins, empty } = await walletCoins(chain, env("PAYER_MNEMONIC"));
    const total = coins.reduce((sum, coin) => sum + coin.cents, 0n);
    console.log(JSON.stringify({
      total: dollars(total),
      coins: coins.map((coin) => ({ slot: coin.slot, address: coin.address, value: dollars(coin.cents) })),
      emptySlots: empty,
    }, null, 2));
  } finally {
    chain.destroy();
  }
}

async function pay(link: string): Promise<void> {
  const cheque = parseCheque(link);
  const statementSigner = productAccountKeypair(env("STATEMENT_MNEMONIC"), process.env.STATEMENT_PRODUCT?.trim() || "peopl.paseo");
  const chain = new PeopleChain();
  try {
    const { coins } = await walletCoins(chain, env("PAYER_MNEMONIC"));
    const spend = selectCoins(coins, cheque.cents);
    if (!spend) {
      const total = coins.reduce((sum, coin) => sum + coin.cents, 0n);
      throw new Error(`wallet holds ${dollars(total)}, payment needs ${dollars(cheque.cents)}`);
    }
    const paid = spend.reduce((sum, coin) => sum + coin.cents, 0n);
    console.error(`paying ${dollars(cheque.cents)} for ${cheque.id} with ${spend.length} coin(s) worth ${dollars(paid)}`);

    const oneTime = spend.map(() => randomCoinSecret());
    const transfers = await Promise.all(
      spend.map((coin, index) => chain.transferCoin(coin.keypair, coinSecretAddress(oneTime[index]!))),
    );
    console.error(`coins moved to one-time keys: ${transfers.join(", ")}`);

    const statement = signedStatement(statementSigner, paymentTopic(cheque.id), encryptPayment(cheque, oneTime));
    const verdict = await submitStatement(PEOPLE_RPC_URL, statement);
    console.log(JSON.stringify({
      paymentId: cheque.id,
      amount: dollars(cheque.cents),
      paid: dollars(paid),
      coinTransfers: transfers,
      oneTimeCoins: oneTime.map(coinSecretAddress),
      statementSigner: ss58Address(statementSigner.publicKey),
      statement: verdict,
    }, null, 2));
  } finally {
    chain.destroy();
  }
}

const [command, argument] = process.argv.slice(2);
if (command === "wallet") await showWallet();
else if (command === "pay" && argument) await pay(argument);
else {
  console.error("usage: bun e2e/payer/pay.ts wallet | pay '<polkadotapp://pay/cheque link>'");
  process.exit(2);
}
