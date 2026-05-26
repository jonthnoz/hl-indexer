import 'reflect-metadata';
import { loadConfig, loadDotEnv } from './config/env.js';
import { createLogger, type Logger } from './logger.js';
import { connectMongo, disconnectMongo } from './persistence/mongo.js';
import { TransferModel } from './persistence/models/transfer.model.js';
import { createHyperliquidClient, INFO_WEIGHT } from './clients/hyperliquidClient.js';
import { createEvmRpc } from './clients/evmRpc.js';
import { createRateLimiter } from './clients/rateLimiter.js';
import { createTokenRegistry } from './registry/tokenRegistry.js';
import { createEvmResolver } from './resolver/evmResolver.js';
import { runIngestionCycle, type IngestionResult } from './pipeline/ingestion.js';
import { runResolutionCycle } from './pipeline/resolution.js';

/** Safety bound on backfill draining per wallet per pass. */
const MAX_DRAIN_CYCLES = 10_000;
/** How often a sleeping loop checks the stop flag (shutdown latency bound). */
const STOP_POLL_MS = 200;

type LogSink = Pick<Logger, 'info' | 'warn' | 'error'>;

/** Sleep `ms`, resolving early once `shouldStop()` turns true (so SIGTERM wakes loops). */
export function sleepOrStop(ms: number, shouldStop: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (shouldStop()) return resolve();
    const poll = setInterval(
      () => {
        if (shouldStop()) {
          clearInterval(poll);
          clearTimeout(timer);
          resolve();
        }
      },
      Math.min(ms, STOP_POLL_MS),
    );
    const timer = setTimeout(() => {
      clearInterval(poll);
      resolve();
    }, ms);
  });
}

/**
 * One ingestion pass over all wallets. Per-wallet failures are isolated (logged,
 * next wallet proceeds); `shouldStop` is checked between wallets and inside each
 * wallet's full-page backfill drain so shutdown is prompt.
 *
 * This is deliberately sequential. A single wallet must page in cursor order, and
 * running all wallets' full-page drains in parallel would multiply `/info` request
 * bursts during backfill (the public endpoint rate-limits before Mongo does).
 * If this needs more throughput, prefer bounded concurrency or round-robin
 * one-page-per-wallet scheduling over an unbounded `Promise.all`.
 */
export async function runIngestionPass(
  wallets: string[],
  ingest: (wallet: string) => Promise<IngestionResult>,
  shouldStop: () => boolean,
  logger: LogSink,
): Promise<void> {
  for (const wallet of wallets) {
    if (shouldStop()) break;
    try {
      let guard = 0;
      let result: IngestionResult;
      let bridges = 0;
      do {
        result = await ingest(wallet);
        bridges += result.bridgeCount;
      } while (result.fullPage && ++guard < MAX_DRAIN_CYCLES && !shouldStop());
      // Log only when something was stored.
      if (bridges > 0) logger.info('ingestion: persisted bridges', { wallet, bridges });
    } catch (error) {
      logger.error('ingestion failed', { wallet, error: String(error) });
    }
  }
}

export interface LoopOptions {
  cycle: () => Promise<void>;
  shouldStop: () => boolean;
  intervalMs: number;
  logger: LogSink;
  label: string;
  /** Injectable sleeper for tests; defaults to the wakeable `sleepOrStop`. */
  sleep?: (ms: number, shouldStop: () => boolean) => Promise<void>;
}

/**
 * Run `cycle` repeatedly until `shouldStop()`. Each cycle is wrapped in
 * try/catch that logs and continues — the loop's promise never rejects, so one
 * transient error can't tear down the worker (or its sibling loop via Promise.all).
 */
export async function runLoop(opts: LoopOptions): Promise<void> {
  const sleep = opts.sleep ?? sleepOrStop;
  while (!opts.shouldStop()) {
    try {
      await opts.cycle();
    } catch (error) {
      opts.logger.error(`${opts.label} cycle failed`, { error: String(error) });
    }
    if (opts.shouldStop()) break;
    await sleep(opts.intervalMs, opts.shouldStop);
  }
}

/** Long-running entrypoint: ingestion and resolution run as independent loops. */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  await connectMongo(config.mongodbUri);
  await TransferModel.syncIndexes();

  let stopping = false;
  const shouldStop = (): boolean => stopping;
  const stop = (signal: string): void => {
    logger.info('shutdown signal received, finishing in-flight work', { signal });
    stopping = true;
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  const httpRetry = {
    retries: config.httpMaxRetries,
    baseMs: config.httpBackoffBaseMs,
    timeoutMs: config.httpTimeoutMs,
  };
  // One limiter per endpoint (separate hosts = separate budgets). HL capacity is set to
  // the per-call weight so the first call doesn't wait; the fallback RPC is unthrottled
  // by default (permitsPerMin 0).
  const evmLimiter = createRateLimiter({ permitsPerMin: config.hyperevmRpcMaxRpm });
  const evmFallbackLimiter = createRateLimiter({ permitsPerMin: config.hyperevmFallbackRpcMaxRpm });
  const hlLimiter = createRateLimiter({
    permitsPerMin: config.hlInfoMaxWeightPerMin,
    capacity: INFO_WEIGHT,
  });
  const hlClient = createHyperliquidClient({
    infoUrl: config.hlInfoUrl,
    retry: httpRetry,
    rateLimiter: hlLimiter,
  });
  const registry = createTokenRegistry(hlClient);
  const resolver = await createEvmResolver({
    primaryRpc: createEvmRpc({
      url: config.hyperevmRpcUrl,
      retry: httpRetry,
      rateLimiter: evmLimiter,
    }),
    fallbackRpc: config.hyperevmFallbackRpcUrl
      ? createEvmRpc({
          url: config.hyperevmFallbackRpcUrl,
          retry: httpRetry,
          rateLimiter: evmFallbackLimiter,
        })
      : undefined,
    chainId: config.hyperevmChainId,
    logger,
  });
  const fromTimeFor = (wallet: string): number =>
    config.fromTimeOverrides[wallet] ?? config.fromTimeDefault;

  logger.info('worker started', { wallets: config.wallets.length });
  await Promise.all([
    runLoop({
      label: 'ingestion',
      shouldStop,
      intervalMs: config.ingestPollMs,
      logger,
      cycle: () =>
        runIngestionPass(
          config.wallets,
          (w) => runIngestionCycle(w, { hlClient, registry, fromTimeFor }),
          shouldStop,
          logger,
        ),
    }),
    runLoop({
      label: 'resolution',
      shouldStop,
      intervalMs: config.resolvePollMs,
      logger,
      cycle: async () => {
        const r = await runResolutionCycle({
          resolver,
          maxAttempts: config.resolveMaxAttempts,
          limit: config.resolveBatchSize,
          logger,
        });
        // Skip the all-zero cycles of an idle tail; surface real progress / retirements.
        if (r.matched > 0 || r.unresolved > 0) logger.info('resolution cycle', r);
      },
    }),
  ]);

  await disconnectMongo();
  logger.info('worker stopped');
}

// Only run when executed directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    // Deliberate console.error on the fatal path: synchronous-to-stderr and dependency-free
    // (no logger lifecycle); winston's async transport could be truncated by the immediate exit.
    console.error('fatal worker error', err);
    process.exit(1);
  });
}
