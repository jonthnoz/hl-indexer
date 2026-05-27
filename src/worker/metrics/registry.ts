// Single source of truth for the worker's prom-client registry. Counters are
// incremented in-process by the call wrappers (constructor-injected); gauges
// for the enrichment queue are attached once the queue exists.

import { Counter, Gauge } from "prom-client";

import { createServiceRegistry, registerBuildInfo } from "../../metrics/serviceRegistry.js";

export const workerRegistry = createServiceRegistry("worker");

export const primaryRpcCallsTotal = new Counter({
  name: "hl_indexer_primary_rpc_calls_total",
  help: "Primary block-scan RPC calls by outcome.",
  labelNames: ["outcome"],
  registers: [workerRegistry],
});

export const hlLedgerLookupCallsTotal = new Counter({
  name: "hl_indexer_hl_ledger_lookup_calls_total",
  help: "HL userNonFundingLedgerUpdates lookups by outcome.",
  labelNames: ["outcome"],
  registers: [workerRegistry],
});

export const hashVerifyTotal = new Counter({
  name: "hl_indexer_hash_verify_total",
  help: "Hash-verification spot-check outcomes (ok/mismatch/lag/rpc_error).",
  labelNames: ["outcome"],
  registers: [workerRegistry],
});

export const logEventsTotal = new Counter({
  name: "hl_indexer_log_events_total",
  help: "Worker log events by level (error/warn).",
  labelNames: ["level"],
  registers: [workerRegistry],
});

// Process-lifetime enrichment throughput (reset on restart; use rate()). The
// exact DB totals live in /healthz — these are the scrapeable throughput signal.
export const transfersMatchedTotal = new Counter({
  name: "hl_indexer_transfers_matched_total",
  help: "Transfers transitioned to matched (process-lifetime).",
  registers: [workerRegistry],
});

export const transfersEnrichFailedTotal = new Counter({
  name: "hl_indexer_transfers_enrich_failed_total",
  help: "Transfers transitioned to enrich_failed (process-lifetime).",
  registers: [workerRegistry],
});

/**
 * In-process primary-loop observations, updated by the loop and read by the
 * gauges at scrape time — so cursor/head-lag are owned by the observing worker,
 * not queried from Mongo by the API. `head_lag_blocks` is only trustworthy
 * paired with `primary_last_success_unixtime` (a wedged loop freezes the lag at
 * a stale-but-healthy value).
 */
export class PrimaryMetrics {
  private cursor: number | null = null;
  private head: number | null = null;
  private lastSuccessSec: number | null = null;

  setCursor(block: number): void {
    this.cursor = block;
  }
  setHead(block: number): void {
    this.head = block;
  }
  markSuccess(nowMs: number = Date.now()): void {
    this.lastSuccessSec = Math.floor(nowMs / 1000);
  }

  get cursorBlock(): number | null {
    return this.cursor;
  }
  get headLag(): number | null {
    return this.cursor !== null && this.head !== null ? Math.max(0, this.head - this.cursor) : null;
  }
  get lastSuccessUnixtime(): number | null {
    return this.lastSuccessSec;
  }
}

let primaryGaugesRegistered = false;

/** Attach the primary-loop gauges (cursor, head-lag, last-success). Once-only. */
export function registerPrimaryGauges(m: PrimaryMetrics): void {
  if (primaryGaugesRegistered) return;
  primaryGaugesRegistered = true;

  new Gauge({
    name: "hl_indexer_cursor_block_number",
    help: "Primary cursor block.",
    registers: [workerRegistry],
    collect(): void {
      if (m.cursorBlock !== null) this.set(m.cursorBlock);
    },
  });
  new Gauge({
    name: "hl_indexer_head_lag_blocks",
    help: "Chain head minus cursor (trust only with primary_last_success_unixtime).",
    registers: [workerRegistry],
    collect(): void {
      if (m.headLag !== null) this.set(m.headLag);
    },
  });
  new Gauge({
    name: "hl_indexer_primary_last_success_unixtime",
    help: "Unix time of the last successful primary tick; time()-this = staleness.",
    registers: [workerRegistry],
    collect(): void {
      if (m.lastSuccessUnixtime !== null) this.set(m.lastSuccessUnixtime);
    },
  });
}

export const setBuildInfo = registerBuildInfo(workerRegistry);

/** Live reads the enrichment loop exposes for the queue gauges. */
export interface EnrichmentQueueGaugeSource {
  getDepth(): number;
  getOldestEnqueuedAt(): Date | null;
}

let queueGaugesRegistered = false;

/**
 * Attach the enrichment-queue gauges. Called once by the worker after the
 * queue is constructed (no-op if called again). The `collect` callbacks
 * read live in-memory state at scrape time.
 */
export function registerEnrichmentQueueGauges(source: EnrichmentQueueGaugeSource): void {
  if (queueGaugesRegistered) return;
  queueGaugesRegistered = true;

  new Gauge({
    name: "hl_indexer_enrichment_queue_depth",
    help: "Current enrichment FIFO depth.",
    registers: [workerRegistry],
    collect(): void {
      this.set(source.getDepth());
    },
  });

  new Gauge({
    name: "hl_indexer_enrichment_queue_oldest_age_seconds",
    help: "Age of the oldest queued enrichment, in seconds (0 when empty; pair with hl_indexer_enrichment_queue_depth to tell empty from just-enqueued).",
    registers: [workerRegistry],
    collect(): void {
      const oldest = source.getOldestEnqueuedAt();
      this.set(oldest === null ? 0 : (Date.now() - oldest.getTime()) / 1000);
    },
  });
}
