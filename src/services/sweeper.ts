// Sole enqueue point. Scans pending_hl rows whose retry-delay window has
// elapsed and enqueues them (block-order, deduped by the queue). Skips while
// HL info is rate-limited — the enricher would only pause on the same window.

import type { Types } from "mongoose";

import { ENRICHMENT_DELAY_MS } from "../config/constants.js";
import type { EnrichmentQueue } from "./enrichmentQueue.js";
import type { EnrichmentState } from "./enrichmentState.js";

export interface SweeperDeps {
  queue: EnrichmentQueue;
  state: EnrichmentState;
  findSweepablePending: (olderThan: Date) => Promise<Types.ObjectId[]>;
  now?: () => number;
}

export async function sweeperTick(deps: SweeperDeps): Promise<void> {
  const now = (deps.now ?? Date.now)();
  if (now < deps.state.hlInfoNotBeforeAt) return; // HL paused — don't churn the queue

  const ids = await deps.findSweepablePending(new Date(now - ENRICHMENT_DELAY_MS));
  for (const id of ids) {
    deps.queue.enqueue(id);
  }
}
