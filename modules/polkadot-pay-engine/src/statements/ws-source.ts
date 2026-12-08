// SPDX-License-Identifier: GPL-3.0-or-later
import type { EngineLogger, StatementSource } from "../types.js";
import { StatementRpcClient, type StatementConnectionState } from "./rpc-client.js";

export type WsStatementSource = StatementSource & { connectionState(): StatementConnectionState };

export function createWsStatementSource(options: { url: string; logger?: EngineLogger }): WsStatementSource {
  const handlers = new Map<string, (hexStatements: string[]) => void>();
  let state: StatementConnectionState = "reconnecting";
  const client = new StatementRpcClient({
    url: options.url,
    logger: options.logger,
    onStatements: (topicHex, statements) => handlers.get(topicHex)?.(statements),
    onStateChange: (next) => {
      state = next;
    },
  });
  return {
    start: () => client.start(),
    stop: () => client.stop(),
    subscribe(topicHex, onHexStatements) {
      handlers.set(topicHex, onHexStatements);
      client.subscribe(topicHex);
    },
    unsubscribe(topicHex) {
      handlers.delete(topicHex);
      client.unsubscribe(topicHex);
    },
    connectionState: () => state,
  };
}
