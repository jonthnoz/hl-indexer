import 'reflect-metadata';
import { loadConfig, loadDotEnv } from './config/env.js';
import { createLogger } from './logger.js';
import { connectMongo, disconnectMongo } from './persistence/mongo.js';
import { TransferModel } from './persistence/models/transfer.model.js';
import { createApp } from './rest/app.js';

/** REST API entrypoint: connect Mongo, serve the app, shut down gracefully. */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  await connectMongo(config.mongodbUri);
  // Additive (never drops) and idempotent — safe on a read-only API boot and across
  // instances; the worker remains the schema owner that may syncIndexes().
  await TransferModel.createIndexes();
  const app = createApp({ wallets: config.wallets, logger });

  const server = app.listen(config.port, () => {
    logger.info('api listening', { port: config.port });
  });
  // Keep-alive must outlive a typical ~60s load-balancer idle timeout, and headers must
  // outlive keep-alive, to avoid connection races that surface as 502s at the proxy.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return; // idempotent: a repeated signal must not re-close or stack timers
    shuttingDown = true;
    logger.info('shutting down api', { signal });
    // Force-exit if a hung keep-alive connection (server.close) or a stuck disconnect blocks exit.
    // .unref() so the timer alone never keeps the process alive; not cleared, so it guards both phases.
    const force = setTimeout(() => {
      logger.error('forced shutdown timed out');
      process.exit(1);
    }, 10_000);
    force.unref();
    server.close(() => {
      void disconnectMongo()
        .then(() => process.exit(0))
        .catch(() => process.exit(1));
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    // Deliberate console.error on the fatal path: synchronous-to-stderr and dependency-free
    // (no logger lifecycle); winston's async transport could be truncated by the immediate exit.
    console.error('fatal api error', err);
    process.exit(1);
  });
}
