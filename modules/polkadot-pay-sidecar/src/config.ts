// SPDX-License-Identifier: GPL-3.0-or-later
export interface SidecarConfig {
  network: string;
  masterKey: Uint8Array;
  apiKey: string;
  databasePath: string;
  host: string;
  port: number;
  baseUrl: string;
  shopName: string;
  webhook: { url: string; secret: string } | null;
  operatorMnemonic: string | null;
  settlementAccountPath: string;
  simulation: { includeMs: number; finalityMs: number } | null;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

type Environment = Readonly<Record<string, string | undefined>>;

const MASTER_KEY_HEX = /^[0-9a-fA-F]{64}$/;
const DEFAULT_PORT = 8790;
const DEFAULT_SIMULATE_INCLUDE_MS = 2_500;
const DEFAULT_SIMULATE_FINALITY_MS = 5_000;

function present(env: Environment, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function parseHttpUrl(name: string, value: string, problems: string[]): string | null {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return value;
  } catch {}
  problems.push(`${name} must be an http(s) URL, got ${JSON.stringify(value)}`);
  return null;
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

function parseMilliseconds(env: Environment, name: string, fallback: number, problems: string[]): number {
  const text = present(env, name);
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0) problems.push(`${name} must be a non-negative integer number of milliseconds, got ${JSON.stringify(text)}`);
  return value;
}

export function parseConfig(env: Environment): SidecarConfig {
  const problems: string[] = [];

  const masterKeyHex = present(env, "MASTER_KEY");
  if (masterKeyHex === undefined) problems.push("MASTER_KEY is required: 64 hex characters (32 bytes)");
  else if (!MASTER_KEY_HEX.test(masterKeyHex)) problems.push("MASTER_KEY must be exactly 64 hex characters (32 bytes)");

  const apiKey = present(env, "API_KEY");
  if (apiKey === undefined) problems.push("API_KEY is required");

  const portText = present(env, "PORT");
  const port = portText === undefined ? DEFAULT_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) problems.push(`PORT must be an integer from 1 to 65535, got ${JSON.stringify(portText)}`);

  const baseUrlText = present(env, "BASE_URL") ?? `http://localhost:${port}`;
  const baseUrl = parseHttpUrl("BASE_URL", baseUrlText, problems);

  const webhookUrl = present(env, "WEBHOOK_URL");
  const webhookSecret = present(env, "WEBHOOK_SECRET");
  if ((webhookUrl === undefined) !== (webhookSecret === undefined)) {
    problems.push("WEBHOOK_URL and WEBHOOK_SECRET must be set together or not at all");
  }
  const validWebhookUrl = webhookUrl === undefined ? null : parseHttpUrl("WEBHOOK_URL", webhookUrl, problems);

  const simulate = present(env, "SIMULATE_NETWORK");
  if (simulate !== undefined && simulate !== "1" && simulate !== "0") problems.push(`SIMULATE_NETWORK must be 1 or 0, got ${JSON.stringify(simulate)}`);
  const includeMs = parseMilliseconds(env, "SIMULATE_INCLUDE_MS", DEFAULT_SIMULATE_INCLUDE_MS, problems);
  const finalityMs = parseMilliseconds(env, "SIMULATE_FINALITY_MS", DEFAULT_SIMULATE_FINALITY_MS, problems);

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    network: present(env, "NETWORK") ?? "paseo-next-v2",
    masterKey: hexToBytes(masterKeyHex!),
    apiKey: apiKey!,
    databasePath: present(env, "DATABASE_PATH") ?? "./polkadot-pay.sqlite",
    host: present(env, "HOST") ?? "127.0.0.1",
    port,
    baseUrl: baseUrl!.replace(/\/+$/, ""),
    shopName: present(env, "SHOP_NAME") ?? "Polkadot Pay",
    webhook: validWebhookUrl !== null && webhookSecret !== undefined ? { url: validWebhookUrl, secret: webhookSecret } : null,
    operatorMnemonic: present(env, "OPERATOR_MNEMONIC") ?? null,
    settlementAccountPath: present(env, "SETTLEMENT_ACCOUNT_PATH") ?? "",
    simulation: simulate === "1" ? { includeMs, finalityMs } : null,
  };
}
