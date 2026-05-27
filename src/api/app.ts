// Express app: read endpoints (/transfers, /transfer/:hash, /watchlist) served
// from Mongo only — never the archive RPC — plus the liveness/readiness/health
// probes and /metrics. Errors flow through one envelope middleware.

import express, { type Express, type NextFunction, type Request, type Response, type RequestHandler } from "express";
import mongoose from "mongoose";

import { ENRICHMENT_TICK_MS, POLL_INTERVAL_MS } from "../config/constants.js";
import { TransferStatus } from "../domain/types.js";
import { logger } from "../logger.js";
import { readCursor } from "../repositories/cursor.js";
import {
  countByStatus,
  countTransfersForUser,
  findTransferByHash,
  findTransfersByUser,
} from "../repositories/transfers.js";
import { readWorkerHealth } from "../repositories/workerHealth.js";
import { apiRegistry } from "./metrics/apiRegistry.js";
import { ApiError, errorBody } from "./errors.js";
import { parseHashParam, parseTransfersQuery } from "./validators.js";

const PRIMARY_STALE_MS = Math.max(30_000, 5 * POLL_INTERVAL_MS);
const ENRICHMENT_STALE_MS = Math.max(30_000, 5 * ENRICHMENT_TICK_MS);

const asyncHandler = (fn: RequestHandler): RequestHandler => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function isStale(at: Date | undefined, maxAgeMs: number, now: number): boolean {
  return at === undefined || now - at.getTime() > maxAgeMs;
}

export function buildApp(opts: { watchlist: string[] }): Express {
  const app = express();
  // Intentionally no CORS/helmet/body-limit/compression: this is an internal,
  // read-only, non-browser JSON API with no body parser

  app.get(
    "/transfers",
    asyncHandler(async (req, res) => {
      const query = parseTransfersQuery(req.query as Record<string, unknown>);
      const transfers = await findTransfersByUser(query);
      const tail = transfers.at(-1);
      res.json({
        transfers,
        nextBefore: tail ? `${tail.evmBlockNumber}:${tail.evmTransactionIndex}` : null,
      });
    }),
  );

  app.get(
    "/transfer/:hash",
    asyncHandler(async (req, res) => {
      const row = await findTransferByHash(parseHashParam(req.params.hash));
      if (row === null) throw new ApiError("NOT_FOUND", "no transfer matches that hash");
      res.json(row);
    }),
  );

  // Liveness: shallow process-alive — a wedged event loop won't answer.
  app.get("/livez", (_req, res) => {
    res.status(200).json({ ok: true });
  });

  // Readiness: can the API serve reads? = Mongo reachable. The Compose
  // healthcheck probes this. NOT indexing freshness (that's /healthz) — a
  // stale/down worker must not mark a healthy API unready.
  app.get("/readyz", (_req, res) => {
    const ok = mongoose.connection.readyState === 1;
    res.status(ok ? 200 : 503).json({ ok });
  });

  app.get(
    "/healthz",
    asyncHandler(async (_req, res) => {
      const [cursor, health, pendingHlCount, enrichFailedCount] = await Promise.all([
        readCursor(),
        readWorkerHealth(),
        countByStatus(TransferStatus.PendingHl),
        countByStatus(TransferStatus.EnrichFailed),
      ]);
      const now = Date.now();
      const stale = isStale(health?.primaryHeartbeatAt, PRIMARY_STALE_MS, now) || isStale(health?.enrichmentHeartbeatAt, ENRICHMENT_STALE_MS, now);
      const head = health?.chainHeadBlockNumber;
      const firstMismatchAt = health?.firstMismatchAt ?? null;
      res.status(stale ? 503 : 200).json({
        cursor,
        headLag: cursor !== null && head !== undefined ? Math.max(0, head - cursor) : null,
        primaryHeartbeatAt: health?.primaryHeartbeatAt ?? null,
        enrichmentHeartbeatAt: health?.enrichmentHeartbeatAt ?? null,
        enrichmentQueueDepth: health?.enrichmentQueueDepth ?? null,
        oldestQueuedAgeMs: health?.oldestQueuedAgeMs ?? null,
        tokenRefreshHeartbeatAt: health?.tokenRefreshHeartbeatAt ?? null,
        primaryRpcOk: health?.primaryRpcOk ?? false,
        lastHashVerifyAttemptAt: health?.lastHashVerifyAttemptAt ?? null,
        lastHashVerifyAt: health?.lastHashVerifyAt ?? null,
        lastHashVerifyOutcome: health?.lastHashVerifyOutcome ?? null,
        hashVerifyOkCount: health?.hashVerifyOkCount ?? 0,
        hashVerifyMismatchCount: health?.hashVerifyMismatchCount ?? 0,
        hashVerifyLagCount: health?.hashVerifyLagCount ?? 0,
        hashVerifyRpcErrorCount: health?.hashVerifyRpcErrorCount ?? 0,
        hashVerifyActive: health?.hashVerifyActive ?? false,
        hashVerifyEscalated: health?.hashVerifyEscalated ?? false,
        hashVerifyConsecutiveMismatches: health?.hashVerifyConsecutiveMismatches ?? 0,
        firstMismatchAt,
        lastMismatchAt: health?.lastMismatchAt ?? null,
        lastMismatchBlock: health?.lastMismatchBlock ?? null,
        lastMismatchReasons: health?.lastMismatchReasons ?? [],
        mismatchActiveMs: firstMismatchAt ? now - firstMismatchAt.getTime() : null,
        pendingHlCount,
        enrichFailedCount,
        tokenMapRefreshedAt: health?.tokenMapRefreshedAt ?? null,
        ...(stale && { stale: true }),
      });
    }),
  );

  app.get(
    "/watchlist",
    asyncHandler(async (_req, res) => {
      const watchlist = await Promise.all(
        opts.watchlist.map(async (address) => ({ address, count: await countTransfersForUser(address) })),
      );
      res.json({ watchlist });
    }),
  );

  app.get(
    "/metrics",
    asyncHandler(async (_req, res) => {
      const body = await apiRegistry.metrics(); // await the body first: a scrape failure must still be able to 500
      res.set("content-type", apiRegistry.contentType);
      res.end(body);
    }),
  );

  // Unmatched route → the structured envelope (not Express's default HTML 404),
  // so every response on this JSON API has the same shape.
  app.use((_req: Request, _res: Response, next: NextFunction) => next(new ApiError("NOT_FOUND", "route not found")));

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ApiError) {
      res.status(err.status).json(errorBody(err.code, err.message));
      return;
    }
    // Mongo unreachable (disconnected, or a driver/network error) → 503.
    const name = err instanceof Error ? err.name : "";
    if (mongoose.connection.readyState !== 1 || /Mongo/.test(name)) {
      res.status(503).json(errorBody("SERVICE_UNAVAILABLE", "datastore unavailable"));
      return;
    }
    // A genuine server fault — log method/path/stack to locate it; the client
    // still gets the opaque envelope (no stack leak).
    logger.error("unhandled API error", {
      method: req.method,
      path: req.path,
      err: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    res.status(500).json(errorBody("INTERNAL", "internal error"));
  });

  return app;
}
