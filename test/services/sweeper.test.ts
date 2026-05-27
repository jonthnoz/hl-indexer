import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";

import { ENRICHMENT_RETRY_DELAY_MS, SWEEP_BATCH_SIZE } from "../../src/config/constants.js";
import { EnrichmentQueue } from "../../src/services/enrichmentQueue.js";
import { EnrichmentState } from "../../src/services/enrichmentState.js";
import { sweeperTick } from "../../src/services/sweeper.js";

describe("sweeperTick", () => {
  it("enqueues every sweepable id, deduped by the queue", async () => {
    const queue = new EnrichmentQueue();
    const ids = [new Types.ObjectId(), new Types.ObjectId()];
    const findSweepablePending = vi.fn(async () => ids);
    await sweeperTick({ queue, state: new EnrichmentState(), findSweepablePending, now: () => 1_000_000 });
    expect(queue.getDepth()).toBe(2);
    // a second tick returning the same ids does not double-enqueue
    await sweeperTick({ queue, state: new EnrichmentState(), findSweepablePending, now: () => 1_000_000 });
    expect(queue.getDepth()).toBe(2);
  });

  it("queries with the retry-delay threshold and the bounded batch size", async () => {
    const findSweepablePending = vi.fn(async () => []);
    const now = 1_000_000;
    await sweeperTick({ queue: new EnrichmentQueue(), state: new EnrichmentState(), findSweepablePending, now: () => now });
    expect(findSweepablePending).toHaveBeenCalledWith(new Date(now - ENRICHMENT_RETRY_DELAY_MS), SWEEP_BATCH_SIZE);
  });

  it("skips enqueueing while HL info is rate-limited", async () => {
    const queue = new EnrichmentQueue();
    const state = new EnrichmentState();
    state.hlInfoNotBeforeAt = 2_000_000;
    const findSweepablePending = vi.fn(async () => [new Types.ObjectId()]);
    await sweeperTick({ queue, state, findSweepablePending, now: () => 1_000_000 });
    expect(findSweepablePending).not.toHaveBeenCalled();
    expect(queue.getDepth()).toBe(0);
  });
});
