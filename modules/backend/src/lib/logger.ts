// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import type { EngineLogger } from "@parity/polkadot-pay-engine";
import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  base: { service: "payment-processor-api" },
});

export const engineLogger: EngineLogger = {
  debug: (fields) => logger.debug(fields),
  info: (fields) => logger.info(fields),
  warn: (fields) => logger.warn(fields),
  error: (fields) => logger.error(fields),
};
