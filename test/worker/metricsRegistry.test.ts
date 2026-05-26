import { afterEach, describe, expect, it } from "vitest";

import {
  archiveRpcCallsTotal,
  registerEnrichmentQueueGauges,
  workerRegistry,
} from "../../src/worker/metrics/registry.js";

afterEach(() => {
  workerRegistry.resetMetrics();
});

describe("worker metrics registry", () => {
  it("exposes the archive RPC counter with its outcome label", async () => {
    archiveRpcCallsTotal.inc({ outcome: "ok" });
    archiveRpcCallsTotal.inc({ outcome: "rate_limited" });
    const text = await workerRegistry.metrics();
    expect(text).toContain('hl_indexer_archive_rpc_calls_total{outcome="ok"');
    expect(text).toContain('hl_indexer_archive_rpc_calls_total{outcome="rate_limited"');
    expect(text).toContain('service="worker"');
  });

  it("registers queue gauges that read live state; oldest-age omitted when empty", async () => {
    let depth = 0;
    let oldest: Date | null = null;
    registerEnrichmentQueueGauges({
      getDepth: () => depth,
      getOldestEnqueuedAt: () => oldest,
    });

    let text = await workerRegistry.metrics();
    expect(text).toMatch(/hl_indexer_enrichment_queue_depth\{[^}]*\} 0/);
    // Empty queue → oldest-age 0 (depth 0 disambiguates).
    expect(text).toMatch(/hl_indexer_enrichment_queue_oldest_age_seconds\{[^}]*\} 0/);

    depth = 4;
    oldest = new Date(Date.now() - 12_000);
    text = await workerRegistry.metrics();
    expect(text).toMatch(/hl_indexer_enrichment_queue_depth\{[^}]*\} 4/);
    expect(text).toMatch(/hl_indexer_enrichment_queue_oldest_age_seconds\{[^}]*\} 1[12](\.\d+)?/);
  });
});
