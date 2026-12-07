// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
/**
 * Scripted payer for end-to-end tests (Paseo Next V2).
 *
 *   bun e2e/payer/pay.ts wallet          # spendable coins, too-old coins, and empty slots
 *   bun e2e/payer/pay.ts pay '<link>'    # pay with coins that can still move twice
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
  type Keypair,
  MAXIMUM_COIN_AGE,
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
  type WalletCoin = { slot: number; keypair: Keypair; address: string; cents: bigint; age: number };
  const coins: WalletCoin[] = [];
  const tooOldCoins: WalletCoin[] = [];
  const empty = [];
  for (const { slot, keypair, address, coin } of slots) {
    if (!coin) {
      empty.push(address);
    } else if (coin.instance === COINAGE_INSTANCE) {
      // Leave one transfer for the server to collect the coin.
      const bucket = coin.age + 1 < MAXIMUM_COIN_AGE ? coins : tooOldCoins;
      bucket.push({ slot, keypair, address, cents: coinCents(coin.exponent), age: coin.age });
    }
  }
  return { coins, tooOldCoins, empty };
}

async function showWallet(): Promise<void> {
  const chain = new PeopleChain();
  try {
    const { coins, tooOldCoins, empty } = await walletCoins(chain, env("PAYER_MNEMONIC"));
    const total = coins.reduce((sum, coin) => sum + coin.cents, 0n);
    const showCoin = ({ slot, address, cents, age }: (typeof coins)[number]) =>
      ({ slot, address, value: dollars(cents), age });
    console.log(JSON.stringify({
      total: dollars(total),
      coins: coins.map(showCoin),
      tooOldCoins: tooOldCoins.map(showCoin),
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
      throw new Error(`wallet holds ${dollars(total)} in spendable coins, payment needs ${dollars(cheque.cents)}`);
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
