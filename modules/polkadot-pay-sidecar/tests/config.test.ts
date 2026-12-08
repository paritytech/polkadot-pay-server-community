// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig } from "../src/config.js";

const MASTER_KEY = "ab".repeat(32);
const minimal = { MASTER_KEY, API_KEY: "secret" };

function problemsOf(env: Record<string, string>): string[] {
  try {
    parseConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  throw new Error("expected a ConfigError");
}

describe("parseConfig", () => {
  test("applies the documented defaults", () => {
    const config = parseConfig(minimal);

    expect(config).toMatchObject({
      network: "paseo-next-v2",
      apiKey: "secret",
      databasePath: "./polkadot-pay.sqlite",
      host: "127.0.0.1",
      port: 8790,
      baseUrl: "http://localhost:8790",
      shopName: "Polkadot Pay",
      webhook: null,
      operatorMnemonic: null,
      settlementAccountPath: "",
    });
    expect(config.masterKey).toEqual(new Uint8Array(32).fill(0xab));
  });

  test("default BASE_URL follows PORT, and a trailing slash is dropped from an explicit one", () => {
    expect(parseConfig({ ...minimal, PORT: "9000" }).baseUrl).toBe("http://localhost:9000");
    expect(parseConfig({ ...minimal, BASE_URL: "https://pay.example.test/" }).baseUrl).toBe("https://pay.example.test");
  });

  test("reads every optional setting", () => {
    const config = parseConfig({
      ...minimal,
      NETWORK: "other",
      DATABASE_PATH: "/data/pay.sqlite",
      HOST: "0.0.0.0",
      PORT: "9001",
      SHOP_NAME: "Corner Cafe",
      WEBHOOK_URL: "https://shop.example.test/hook",
      WEBHOOK_SECRET: "whsec",
      OPERATOR_MNEMONIC: "word word word",
      SETTLEMENT_ACCOUNT_PATH: "//pay",
    });

    expect(config).toMatchObject({
      network: "other",
      databasePath: "/data/pay.sqlite",
      host: "0.0.0.0",
      port: 9001,
      shopName: "Corner Cafe",
      webhook: { url: "https://shop.example.test/hook", secret: "whsec" },
      operatorMnemonic: "word word word",
      settlementAccountPath: "//pay",
    });
  });

  test("treats empty values as unset", () => {
    const config = parseConfig({ ...minimal, PORT: "", WEBHOOK_URL: "", WEBHOOK_SECRET: "", OPERATOR_MNEMONIC: "" });
    expect(config.port).toBe(8790);
    expect(config.webhook).toBeNull();
    expect(config.operatorMnemonic).toBeNull();
  });

  test("lists every problem at once", () => {
    const problems = problemsOf({ PORT: "99999", BASE_URL: "ftp://x", WEBHOOK_URL: "https://x.test" });

    expect(problems).toHaveLength(5);
    expect(problems.join("\n")).toContain("MASTER_KEY is required");
    expect(problems.join("\n")).toContain("API_KEY is required");
    expect(problems.join("\n")).toContain("PORT must be");
    expect(problems.join("\n")).toContain("BASE_URL must be");
    expect(problems.join("\n")).toContain("WEBHOOK_URL and WEBHOOK_SECRET");
  });

  test("the error message names every problem", () => {
    expect(() => parseConfig({})).toThrow(/MASTER_KEY is required[\s\S]*API_KEY is required/);
  });

  test.each(["short", "zz".repeat(32), "ab".repeat(33)])("rejects MASTER_KEY %p", (key) => {
    expect(problemsOf({ ...minimal, MASTER_KEY: key })).toEqual(["MASTER_KEY must be exactly 64 hex characters (32 bytes)"]);
  });

  test("rejects a webhook secret without a url and a url without a secret", () => {
    expect(problemsOf({ ...minimal, WEBHOOK_SECRET: "s" })).toHaveLength(1);
    expect(problemsOf({ ...minimal, WEBHOOK_URL: "https://x.test" })).toHaveLength(1);
  });

  test("rejects a webhook url that is not http(s)", () => {
    expect(problemsOf({ ...minimal, WEBHOOK_URL: "not a url", WEBHOOK_SECRET: "s" })).toEqual([
      'WEBHOOK_URL must be an http(s) URL, got "not a url"',
    ]);
  });

  test.each(["0", "abc", "1.5", "70000", "0x10", "1e3", "-1"])("rejects PORT %p", (port) => {
    expect(problemsOf({ ...minimal, PORT: port })[0]).toContain("PORT must be an integer");
  });

  test("rejects credentials in BASE_URL and in WEBHOOK_URL, which would be published or silently not sent", () => {
    expect(problemsOf({ ...minimal, BASE_URL: "https://user:secret@pay.example.test" })).toEqual([
      "BASE_URL must not contain a user name or password",
    ]);
    expect(problemsOf({ ...minimal, WEBHOOK_URL: "https://user:secret@shop.example.test/hook", WEBHOOK_SECRET: "s" })).toEqual([
      "WEBHOOK_URL must not contain a user name or password",
    ]);
  });

  describe("simulated network", () => {
    test("is off by default and when set to 0", () => {
      expect(parseConfig(minimal).simulation).toBeNull();
      expect(parseConfig({ ...minimal, SIMULATE_NETWORK: "0" }).simulation).toBeNull();
    });

    test("SIMULATE_NETWORK=1 enables it with the documented delays", () => {
      expect(parseConfig({ ...minimal, SIMULATE_NETWORK: "1" }).simulation).toEqual({ includeMs: 2500, finalityMs: 5000 });
    });

    test("reads the delays", () => {
      const config = parseConfig({ ...minimal, SIMULATE_NETWORK: "1", SIMULATE_INCLUDE_MS: "100", SIMULATE_FINALITY_MS: "0" });
      expect(config.simulation).toEqual({ includeMs: 100, finalityMs: 0 });
    });

    test("needs no operator mnemonic", () => {
      expect(() => parseConfig({ ...minimal, SIMULATE_NETWORK: "1" })).not.toThrow();
    });

    test("rejects a switch that is not 1 or 0 and delays that are not milliseconds", () => {
      expect(problemsOf({ ...minimal, SIMULATE_NETWORK: "yes" })).toEqual(['SIMULATE_NETWORK must be 1 or 0, got "yes"']);
      expect(problemsOf({ ...minimal, SIMULATE_INCLUDE_MS: "-1" })).toHaveLength(1);
      expect(problemsOf({ ...minimal, SIMULATE_INCLUDE_MS: "soon" })).toHaveLength(1);
      expect(problemsOf({ ...minimal, SIMULATE_INCLUDE_MS: "1e3" })).toHaveLength(1);
      expect(problemsOf({ ...minimal, SIMULATE_INCLUDE_MS: "3000000000" })).toHaveLength(1);
      expect(problemsOf({ ...minimal, SIMULATE_FINALITY_MS: "soon" })).toHaveLength(1);
    });
  });
});
