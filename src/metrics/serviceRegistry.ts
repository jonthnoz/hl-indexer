// Shared metrics plumbing — mechanics, not ownership: each process builds its
// own registry here, then defines its own (owned) metrics in api/ and worker/.

import { hostname } from "node:os";

import { Gauge, Registry, collectDefaultMetrics } from "prom-client";

/** A per-process registry with the standard {service, instance} default labels and Node default metrics. */
export function createServiceRegistry(service: "api" | "worker"): Registry {
  const registry = new Registry();
  registry.setDefaultLabels({ service, instance: hostname() });
  collectDefaultMetrics({ register: registry });
  return registry;
}

/**
 * Define the `hl_indexer_info` build-identity gauge once; the returned setter
 * only `.set()`s, so it's idempotent — callable more than once without the
 * re-registration throw a fresh `new Gauge` per call would cause.
 */
export function registerBuildInfo(registry: Registry): (version: string, gitSha: string, buildTs: string) => void {
  const gauge = new Gauge({
    name: "hl_indexer_info",
    help: "Build identity (always 1).",
    labelNames: ["version", "git_sha", "build_ts"],
    registers: [registry],
  });
  return (version, gitSha, buildTs) => gauge.set({ version, git_sha: gitSha, build_ts: buildTs }, 1);
}
