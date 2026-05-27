// SIGINT/SIGTERM registration with a re-entry guard: the shutdown runs once;
// repeated signals are logged and ignored.

import { logger } from "../logger.js";

export function registerShutdownSignals(shutdown: () => Promise<void>): void {
  let started = false;
  const onSignal = (sig: NodeJS.Signals): void => {
    if (started) {
      logger.info("shutdown signal received again, ignoring", { sig });
      return;
    }
    started = true;
    logger.info("shutting down", { sig });
    void shutdown();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}
