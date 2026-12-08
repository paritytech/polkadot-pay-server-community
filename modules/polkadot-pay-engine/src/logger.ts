// SPDX-License-Identifier: GPL-3.0-or-later
import type { EngineLogger } from "./types.js";

const ignore = (): void => {};

export const SILENT_LOGGER: EngineLogger = { debug: ignore, info: ignore, warn: ignore, error: ignore };

export function componentLogger(base: EngineLogger, component: string): EngineLogger {
  return {
    debug: (fields) => base.debug({ component, ...fields }),
    info: (fields) => base.info({ component, ...fields }),
    warn: (fields) => base.warn({ component, ...fields }),
    error: (fields) => base.error({ component, ...fields }),
  };
}
