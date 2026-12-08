// SPDX-License-Identifier: GPL-3.0-or-later
import { COIN_SECRET_BYTES } from "@parity/polkadot-pay";

export function joinCoinSecrets(coins: readonly Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(coins.reduce((size, coin) => size + coin.length, 0));
  let offset = 0;
  for (const coin of coins) {
    joined.set(coin, offset);
    offset += coin.length;
  }
  return joined;
}

export function splitCoinSecrets(joined: Uint8Array): Uint8Array[] {
  if (joined.length === 0 || joined.length % COIN_SECRET_BYTES !== 0) {
    throw new Error(`coin blob length ${joined.length} is not a multiple of ${COIN_SECRET_BYTES}`);
  }
  const coins: Uint8Array[] = [];
  for (let offset = 0; offset < joined.length; offset += COIN_SECRET_BYTES) {
    coins.push(joined.slice(offset, offset + COIN_SECRET_BYTES));
  }
  return coins;
}
