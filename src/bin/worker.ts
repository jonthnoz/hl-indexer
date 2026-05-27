// Worker entrypoint: validate env, connect Mongo, build clients + token map,
// start the primary / enrichment(+folded sweep) / token-refresh loops and the
// hash-verification spot-check, expose /metrics, and wire graceful shutdown.

import { ARCHIVE_RPS_CEILING, CHAIN_ID, POLL_INTERVAL_MS, TOKEN_REFRESH_MS } from "../config/constants.js";
import { loadDotEnvFile, loadEnv, type Env } from "../config/env.js";
import { configureLogger, logger } from "../logger.js";
import { ArchiveClient } from "../clients/archiveClient.js";
import { HlInfoClient } from "../clients/hlInfoClient.js";
import { OfficialClient } from "../clients/officialClient.js";
import { TokenBucket } from "../clients/rateLimiter.js";
import { advanceCursor, readCursor } from "../repositories/cursor.js";
import { connectMongo, createIndexes, disconnectMongo } from "../repositories/mongo.js";
import {
  findClaimedHashes,
  findCollisionPeers,
  findSweepablePending,
  getEnrichmentTarget,
  incEnrichAttempts,
  setEnrichFailed,
  updateStatusMatched,
  upsertPending,
  upsertUnclassified,
} from "../repositories/transfers.js";
import {
  bumpEnrichment,
  bumpHashVerify,
  bumpPrimary,
  resetHashVerifyEpisode,
} from "../repositories/workerHealth.js";
import { EnrichmentQueue } from "../services/enrichmentQueue.js";
import { EnrichmentState } from "../services/enrichmentState.js";
import { runEnrichmentLoop, type EnrichmentDeps } from "../services/enrichmentLoop.js";
import { HashVerifier } from "../services/hashVerifier.js";
import { runLoop } from "../services/loopWrapper.js";
import { PrimaryLoop } from "../services/primaryLoop.js";
import { TokenMap } from "../services/tokenMap.js";
import { tokenRefreshTick } from "../services/tokenRefreshLoop.js";
import { attachLogEventsTransport } from "../metrics/logEventsTransport.js";
import { listenOrThrow } from "../lifecycle/listen.js";
import { startMetricsServer } from "../worker/metricsServer.js";
import {
  PrimaryMetrics,
  hashVerifyTotal,
  hlLedgerLookupCallsTotal,
  logEventsTotal,
  primaryRpcCallsTotal,
  registerEnrichmentQueueGauges,
  registerPrimaryGauges,
  setBuildInfo,
  transfersEnrichFailedTotal,
  transfersMatchedTotal,
} from "../worker/metrics/registry.js";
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
  setBuildInfo(process.env.npm_package_version ?? "dev", process.env.GIT_SHA ?? "unknown", process.env.BUILD_TS ?? "unknown");

  await connectMongo(env.MONGO_URI);
  await createIndexes();
  await resetHashVerifyEpisode();

  const archive = new ArchiveClient(env.ARCHIVE_RPC_URL, {
    bucket: new TokenBucket(ARCHIVE_RPS_CEILING),
    counter: primaryRpcCallsTotal,
  });
  const official = new OfficialClient(env.OFFICIAL_RPC_URL);
  const hlInfo = new HlInfoClient(env.HL_INFO_URL, { ledgerCounter: hlLedgerLookupCallsTotal });

  const tokenMap = new TokenMap(hlInfo, archive);
  await tokenMap.loadInitial();

  const queue = new EnrichmentQueue();
  const state = new EnrichmentState();
  registerEnrichmentQueueGauges(queue);

  const primaryMetrics = new PrimaryMetrics();
  registerPrimaryGauges(primaryMetrics);

  const verifier = new HashVerifier({ official, bumpHashVerify, metric: hashVerifyTotal, chainId: CHAIN_ID });

  const primaryLoop = new PrimaryLoop({
    archive,
    tokens: tokenMap,
    readCursor,
    advanceCursor,
    upsertPending,
    upsertUnclassified,
    bumpPrimary,
    verifier,
    metrics: primaryMetrics,
    ...(env.START_BLOCK !== undefined && { startBlock: env.START_BLOCK }),
  });

  const enrichmentDeps: EnrichmentDeps = {
    queue,
    state,
    tokens: tokenMap,
    hlInfo,
    getEnrichmentTarget,
    findSweepablePending,
    findCollisionPeers,
    findClaimedHashes,
    updateStatusMatched,
    incEnrichAttempts,
    setEnrichFailed,
    bumpEnrichment,
    incMatched: () => transfersMatchedTotal.inc(),
    incEnrichFailed: () => transfersEnrichFailedTotal.inc(),
  };

  const metricsServer = startMetricsServer(env.WORKER_METRICS_PORT);
  try {
    await listenOrThrow(metricsServer); // fatal: a fixed-port bind clash means misconfig / a duplicate worker
  } catch (err) {
    await disconnectMongo().catch(() => {});
    fatal("worker metrics server failed", err);
  }
  logger.info("worker started", { metricsPort: env.WORKER_METRICS_PORT, archiveRpcUrl: env.ARCHIVE_RPC_URL, logLevel: env.LOG_LEVEL });
  metricsServer.on("error", (err: Error) => logger.error("worker metrics server error", { err: err.message })); // post-start runtime errors

  const ac = new AbortController();
  const loops = [
    runLoop({
      name: "primary",
      tick: () => primaryLoop.tick(),
      intervalMs: POLL_INTERVAL_MS,
      signal: ac.signal,
      onCaughtError: () => bumpPrimary({ heartbeatAt: new Date(), primaryRpcOk: false }),
    }),
    runEnrichmentLoop(enrichmentDeps, ac.signal),
    runLoop({ name: "tokenRefresh", tick: () => tokenRefreshTick(tokenMap), intervalMs: TOKEN_REFRESH_MS, signal: ac.signal }),
  ];

  registerShutdownSignals(() =>
    shutdownGraceful([
      async () => {
        ac.abort(); // wakes interruptible waits; enrichment loop drains its FIFO
        await Promise.allSettled(loops);
      },
      () => closeServer(metricsServer),
      () => disconnectMongo(),
    ]),
  );
}

main().catch((err) => {
  fatal("worker startup failed", err);
});
