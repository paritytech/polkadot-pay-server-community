// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { blake2b } from "@noble/hashes/blake2.js";

export function blake2_256(data: Uint8Array): Uint8Array {
  return blake2b(data, { dkLen: 32 });
}
