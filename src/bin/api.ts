// API entrypoint: validate env, connect Mongo, serve the REST app + /metrics,
// and wire graceful shutdown.

import { loadDotEnvFile, loadEnv, type Env } from "../config/env.js";
import { configureLogger, logger } from "../logger.js";
import { connectMongo, createIndexes, disconnectMongo } from "../repositories/mongo.js";
import { buildApp } from "../api/app.js";
import { logEventsTotal, setApiBuildInfo } from "../api/metrics/apiRegistry.js";
import { attachLogEventsTransport } from "../metrics/logEventsTransport.js";
import { listenOrThrow } from "../lifecycle/listen.js";
import { closeServer, fatal, shutdownGraceful } from "../lifecycle/shutdown.js";
import { registerShutdownSignals } from "../lifecycle/signals.js";

function loadEnvOrExit(): Env {
  try {
    return loadEnv();
  } catch (err) {
    fatal("invalid environment", err);
  }
}

async function main(): Promise<void> {
  loadDotEnvFile();
  const env = loadEnvOrExit();
  configureLogger(env.LOG_LEVEL);
  attachLogEventsTransport(logEventsTotal);
  setApiBuildInfo(process.env.npm_package_version ?? "dev", process.env.GIT_SHA ?? "unknown", process.env.BUILD_TS ?? "unknown");

  await connectMongo(env.MONGO_URI);
  // Additive + idempotent: the API may boot before/without the worker (both only
  // depend on Mongo), so it ensures its own read-path indexes rather than risk a
  // COLLSCAN on /transfers until the worker happens to run.
  await createIndexes();

  const app = buildApp({ watchlist: env.WATCHLIST_ADDRESSES });
  const server = app.listen(env.API_PORT);
  try {
    await listenOrThrow(server);
  } catch (err) {
    await disconnectMongo().catch(() => {});
    fatal("api server failed", err);
  }
  logger.info("api started", { apiPort: env.API_PORT, logLevel: env.LOG_LEVEL });
  server.on("error", (err: Error) => logger.error("api server error", { err: err.message })); // post-start runtime errors

  registerShutdownSignals(() => shutdownGraceful([() => closeServer(server), () => disconnectMongo()]));
}

main().catch((err) => fatal("api startup failed", err));
