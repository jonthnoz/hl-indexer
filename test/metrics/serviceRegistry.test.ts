import { describe, expect, it } from "vitest";

import { createServiceRegistry, registerBuildInfo } from "../../src/metrics/serviceRegistry.js";

describe("serviceRegistry", () => {
  it("stamps {service, instance} default labels and Node default metrics", async () => {
    const out = await createServiceRegistry("api").metrics();
    expect(out).toContain('service="api"');
    expect(out).toMatch(/instance="/);
    expect(out).toContain("process_cpu_seconds_total"); // a default metric
  });

  it("registerBuildInfo returns an idempotent setter (no re-registration throw)", async () => {
    const registry = createServiceRegistry("worker");
    const setBuildInfo = registerBuildInfo(registry);
    setBuildInfo("1.0.0", "abc123", "2026-01-01");
    expect(() => setBuildInfo("1.0.0", "abc123", "2026-01-01")).not.toThrow();
    const out = await registry.metrics();
    expect(out).toContain("hl_indexer_info");
    expect(out).toContain('git_sha="abc123"');
  });
});
