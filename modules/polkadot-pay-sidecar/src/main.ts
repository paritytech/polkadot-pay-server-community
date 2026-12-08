// SPDX-License-Identifier: GPL-3.0-or-later
import {
  createPaymentEngine,
  createSecretBox,
  createSettlementChain,
  createWsStatementSource,
  PEOPLE_NETWORKS,
  type EngineLogger,
} from "@parity/polkadot-pay-engine";
import { ConfigError, parseConfig } from "./config.js";
import { createHttpHandler } from "./http.js";
import { createWebhookOutbox } from "./outbox.js";
import { createSqliteStore } from "./sqlite-store.js";

type Level = "debug" | "info" | "warn" | "error";

function writeLine(level: Level, fields: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, ...fields })}\n`);
}

const logger: EngineLogger = {
  debug: (fields) => writeLine("debug", fields),
  info: (fields) => writeLine("info", fields),
  warn: (fields) => writeLine("warn", fields),
  error: (fields) => writeLine("error", fields),
};

async function main(): Promise<void> {
  const config = parseConfig(process.env);

  const network = PEOPLE_NETWORKS[config.network];
  if (network === undefined) {
    throw new Error(`Unknown NETWORK ${JSON.stringify(config.network)}; known networks: ${Object.keys(PEOPLE_NETWORKS).join(", ")}`);
  }

  const store = createSqliteStore(config.databasePath);
  const statements = createWsStatementSource({ url: network.peopleRpcUrl, logger });
  const chain =
    config.operatorMnemonic === null
      ? undefined
      : createSettlementChain({
          rpcUrl: network.peopleRpcUrl,
          mnemonic: config.operatorMnemonic,
          accountPath: config.settlementAccountPath,
          coinMaximumAge: network.coinMaximumAge,
          logger,
        });

  const engine = createPaymentEngine({
    network: config.network,
    store,
    statements,
    secrets: createSecretBox(config.masterKey),
    chain,
    logger,
  });

  const outbox =
    config.webhook === null
      ? null
      : createWebhookOutbox({
          databasePath: config.databasePath,
          url: config.webhook.url,
          secret: config.webhook.secret,
          baseUrl: config.baseUrl,
          logger,
        });
  if (outbox !== null) engine.onEvent((event) => outbox.enqueue(event));

  await engine.start();
  outbox?.start();

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    fetch: createHttpHandler({
      engine,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      chainState: statements.connectionState,
      shopName: config.shopName,
      logger,
    }),
  });

  logger.info({
    event: "sidecar listening",
    url: `http://${config.host}:${server.port}`,
    baseUrl: config.baseUrl,
    network: config.network,
    settlementEnabled: chain !== undefined,
    webhooks: outbox !== null,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ event: "shutting down", signal });
    await server.stop();
    await engine.stop();
    await outbox?.stop();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) process.stderr.write(`${error.message}\n`);
  else logger.error({ event: "startup failed", error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
