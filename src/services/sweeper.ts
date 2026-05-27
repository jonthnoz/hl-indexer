// Sole enqueue point. Enqueues pending_hl rows eligible for an attempt — a first
// attempt immediately, a retry once its backoff has elapsed (the split lives in
// findSweepablePending) — deduped by the queue. Skips while HL info is rate-
// limited (state.hlInfoNotBeforeAt): enqueuing then is wasted work, since the
// enricher is paused on that same gate.

import type { Types } from "mongoose";

import { ENRICHMENT_RETRY_DELAY_MS, SWEEP_BATCH_SIZE } from "../config/constants.js";
import type { EnrichmentQueue } from "./enrichmentQueue.js";
import type { EnrichmentState } from "./enrichmentState.js";

export interface SweeperDeps {
  queue: EnrichmentQueue;
  state: EnrichmentState;
  findSweepablePending: (olderThan: Date, limit: number) => Promise<Types.ObjectId[]>;
  now?: () => number;
}

export async function sweeperTick(deps: SweeperDeps): Promise<void> {
  const now = (deps.now ?? Date.now)();
  if (now < deps.state.hlInfoNotBeforeAt) return; // HL paused — don't churn the queue

  const ids = await deps.findSweepablePending(new Date(now - ENRICHMENT_RETRY_DELAY_MS), SWEEP_BATCH_SIZE);
  for (const id of ids) {
    deps.queue.enqueue(id);
  }
}
