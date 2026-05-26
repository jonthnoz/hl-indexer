// Single source of truth for the worker's prom-client registry. Counters are
// incremented in-process by the call wrappers (constructor-injected); gauges
// for the enrichment queue are attached once the queue exists.

import { hostname } from "node:os";

import { Counter, Gauge, Registry, collectDefaultMetrics } from "prom-client";

export const workerRegistry = new Registry();
workerRegistry.setDefaultLabels({ service: "worker", instance: hostname() });
collectDefaultMetrics({ register: workerRegistry });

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

export function setBuildInfo(version: string, gitSha: string, buildTs: string): void {
  new Gauge({
    name: "hl_indexer_info",
    help: "Build identity (always 1).",
    labelNames: ["version", "git_sha", "build_ts"],
    registers: [workerRegistry],
  }).set({ version, git_sha: gitSha, build_ts: buildTs }, 1);
}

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
    help: "Age of the oldest queued enrichment, in seconds (0 when empty; queue_depth=0 disambiguates).",
    registers: [workerRegistry],
    collect(): void {
      const oldest = source.getOldestEnqueuedAt();
      this.set(oldest === null ? 0 : (Date.now() - oldest.getTime()) / 1000);
    },
  });
}
