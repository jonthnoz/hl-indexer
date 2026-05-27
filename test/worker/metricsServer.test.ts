import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { startMetricsServer } from "../../src/worker/metricsServer.js";
import {
  PrimaryMetrics,
  primaryRpcCallsTotal,
  registerPrimaryGauges,
  workerRegistry,
} from "../../src/worker/metrics/registry.js";

let server: ReturnType<typeof startMetricsServer> | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  workerRegistry.resetMetrics(); // keep the shared singleton order-independent
});

async function start(): Promise<number> {
  server = startMetricsServer(0); // ephemeral port
  await new Promise<void>((resolve) => server!.once("listening", () => resolve()));
  return (server.address() as AddressInfo).port;
}

describe("worker metrics server", () => {
  it("serves the worker registry at GET /metrics", async () => {
    primaryRpcCallsTotal.inc({ outcome: "ok" });
    const port = await start();
    const res = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("hl_indexer_primary_rpc_calls_total");
    expect(body).toContain('service="worker"');
  });

  it("returns 404 for any other path", async () => {
    const port = await start();
    const res = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(res.status).toBe(404);
  });

  it("exposes worker-owned primary gauges from in-process state", async () => {
    const m = new PrimaryMetrics();
    m.setHead(1010);
    m.setCursor(1000);
    m.markSuccess(1_700_000_000_000);
    registerPrimaryGauges(m);
    const port = await start();
    const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    expect(text).toMatch(/hl_indexer_cursor_block_number\{[^}]*\} 1000/);
    expect(text).toMatch(/hl_indexer_head_lag_blocks\{[^}]*\} 10/);
    expect(text).toContain("hl_indexer_primary_last_success_unixtime");
  });
});
