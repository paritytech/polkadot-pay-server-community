// SPDX-License-Identifier: GPL-3.0-or-later
import { createHmac } from "node:crypto";
import {
  createPaymentEngine,
  createSecretBox,
  createSettlementChain,
  createWsStatementSource,
  PEOPLE_NETWORKS,
  type EngineLogger,
  type EngineTimings,
  type SettlementChain,
  type StatementSource,
} from "@parity/polkadot-pay-engine";
import { ConfigError, parseConfig } from "./config.js";
import { createHttpHandler, MAX_REQUEST_BODY_BYTES } from "./http.js";
import { createWebhookOutbox, eventForStatusChange } from "./outbox.js";
import { createSimulatedNetwork, createSimulationApi, type SimulatedNetwork } from "./simulator.js";
import { createSqliteStore } from "./sqlite-store.js";

type Level = "debug" | "info" | "warn" | "error";

function describeErrors(_key: string, value: unknown): unknown {
  return value instanceof Error ? { name: value.name, message: value.message } : value;
}

function writeLine(level: Level, fields: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, ...fields }, describeErrors)}\n`);
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const SIMULATED_NETWORK = "simulated";
// The engine waits for a coin claim that is in flight (up to its 60 second inclusion timeout) before it stops.
const SHUTDOWN_DEADLINE_MS = 90_000;
const SIMULATED_TIMINGS: Partial<EngineTimings> = { finalityPollMs: 500 };

const logger: EngineLogger = {
  debug: (fields) => writeLine("debug", fields),
  info: (fields) => writeLine("info", fields),
  warn: (fields) => writeLine("warn", fields),
  error: (fields) => writeLine("error", fields),
};

async function main(): Promise<void> {
  const config = parseConfig(process.env);

  let simulated: SimulatedNetwork | null = null;
  let networkName = config.network;
  let statements: StatementSource & { connectionState(): string };
  let chain: SettlementChain | undefined;
  if (config.simulation !== null) {
    logger.warn({ event: "SIMULATED NETWORK: no real chain, no real money" });
    if (config.operatorMnemonic !== null) logger.warn({ event: "OPERATOR_MNEMONIC ignored: SIMULATE_NETWORK=1 settles on a simulated chain" });
    if (!LOOPBACK_HOSTS.has(config.host)) {
      logger.warn({ event: "SIMULATED NETWORK is reachable from other machines: /simulate/* needs no key and can mark any pending payment paid", host: config.host });
    }
    simulated = createSimulatedNetwork({
      includeAfterMs: config.simulation.includeMs,
      finalizeAfterMs: config.simulation.finalityMs,
      logger,
    });
    networkName = SIMULATED_NETWORK;
    statements = simulated.statements;
    chain = simulated.chain;
  } else {
    const network = Object.hasOwn(PEOPLE_NETWORKS, config.network) ? PEOPLE_NETWORKS[config.network] : undefined;
    if (network === undefined) {
      throw new Error(`Unknown NETWORK ${JSON.stringify(config.network)}; known networks: ${Object.keys(PEOPLE_NETWORKS).join(", ")}`);
    }
    statements = createWsStatementSource({ url: network.peopleRpcUrl, logger });
    chain =
      config.operatorMnemonic === null
        ? undefined
        : createSettlementChain({
            rpcUrl: network.peopleRpcUrl,
            mnemonic: config.operatorMnemonic,
            accountPath: config.settlementAccountPath,
            coinMaximumAge: network.coinMaximumAge,
            logger,
          });
  }

  const store = createSqliteStore(config.databasePath);
  store.assertNetwork(networkName);

  const engine = createPaymentEngine({
    network: networkName,
    store,
    statements,
    secrets: createSecretBox(config.masterKey),
    chain,
    timings: simulated === null ? undefined : SIMULATED_TIMINGS,
    logger,
  });

  const outbox =
    config.webhook === null
      ? null
      : createWebhookOutbox({
          database: store.database,
          url: config.webhook.url,
          secret: config.webhook.secret,
          baseUrl: config.baseUrl,
          logger,
        });
  // The webhook row is written in the transaction that stores the status change, not after it from an engine event.
  if (outbox !== null) {
    store.onStatusChange((record) => {
      const event = eventForStatusChange(record, Date.now());
      if (event !== null) outbox.enqueue(event);
    });
  }

  await engine.start();
  outbox?.start();

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    fetch: createHttpHandler({
      engine,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      idempotencySecret: createHmac("sha256", config.masterKey).update("polkadot-pay-sidecar/idempotency-key/v1").digest(),
      chainState: statements.connectionState,
      shopName: config.shopName,
      simulation: simulated === null ? undefined : createSimulationApi(simulated, store),
      logger,
    }),
  });

  logger.info({
    event: "sidecar listening",
    url: `http://${config.host}:${server.port}`,
    baseUrl: config.baseUrl,
    network: networkName,
    settlementEnabled: chain !== undefined,
    webhooks: outbox !== null,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      logger.warn({ event: "second signal, exiting without waiting", signal });
      process.exit(1);
    }
    shuttingDown = true;
    logger.info({ event: "shutting down", signal });
    const deadline = setTimeout(() => {
      logger.error({ event: "shutdown timed out", afterMs: SHUTDOWN_DEADLINE_MS });
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS);
    let clean = true;
    const steps: [string, () => void | Promise<void>][] = [
      ["http server", () => server.stop()],
      ["engine", () => engine.stop()],
      ["webhook outbox", () => outbox?.stop()],
      ["database", () => store.close()],
    ];
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (error) {
        clean = false;
        logger.error({ event: "shutdown step failed", step: name, error: error instanceof Error ? error.message : String(error) });
      }
    }
    clearTimeout(deadline);
    process.exit(clean ? 0 : 1);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) process.stderr.write(`${error.message}\n`);
  else logger.error({ event: "startup failed", error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
