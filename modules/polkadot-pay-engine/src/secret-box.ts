// SPDX-License-Identifier: GPL-3.0-or-later
import { gcm } from "@noble/ciphers/aes.js";

import type { SecretBox } from "./types.js";

const MASTER_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function createSecretBox(masterKey: Uint8Array): SecretBox {
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new Error(`secret box master key must be ${MASTER_KEY_BYTES} bytes, got ${masterKey.length}`);
  }
  const key = Uint8Array.from(masterKey);
  return {
    seal(plain) {
      const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
      const ciphertext = gcm(key, nonce).encrypt(plain);
      const sealed = new Uint8Array(NONCE_BYTES + ciphertext.length);
      sealed.set(nonce, 0);
      sealed.set(ciphertext, NONCE_BYTES);
      return toBase64(sealed);
    },
    open(sealed) {
      const bytes = fromBase64(sealed);
      if (bytes.length < NONCE_BYTES + TAG_BYTES) throw new Error("sealed secret is too short");
      return gcm(key, bytes.subarray(0, NONCE_BYTES)).decrypt(bytes.subarray(NONCE_BYTES));
    },
  };
}
