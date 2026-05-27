// In-memory FIFO feeding the single serial enrichment consumer. Dedup is
// internal: enqueue is a no-op if the id is already queued or in flight, so a
// sweeper tick firing before the previous batch drains can't double-enqueue.
// The enricher calls release() in its finally once an event is fully handled.

import type { Types } from "mongoose";

import { ENRICHMENT_QUEUE_MAX_DEPTH } from "../config/constants.js";

interface Entry {
  id: Types.ObjectId;
  enqueuedAt: Date;
}

export class EnrichmentQueue {
  private items: Entry[] = [];
  /** ids queued or currently in flight (dequeued, not yet released). */
  private tracked = new Set<string>();

  constructor(private readonly maxDepth: number = ENRICHMENT_QUEUE_MAX_DEPTH) {}

  /**
   * Returns false if the id is already queued/in-flight (deduped) or the queue
   * is at capacity (skipped — the row stays pending_hl and is re-offered by the
   * next sweep). Caps on resident depth, not the in-flight set.
   */
  enqueue(id: Types.ObjectId): boolean {
    if (this.items.length >= this.maxDepth) return false;
    const key = id.toString();
    if (this.tracked.has(key)) return false;
    this.tracked.add(key);
    this.items.push({ id, enqueuedAt: new Date() });
    return true;
  }

  dequeue(): Types.ObjectId | null {
    return this.items.shift()?.id ?? null;
  }

  /** Drop the id from the dedup set once the enricher is done with it. */
  release(id: Types.ObjectId): void {
    this.tracked.delete(id.toString());
  }

  getDepth(): number {
    return this.items.length;
  }

  getOldestEnqueuedAt(): Date | null {
    return this.items[0]?.enqueuedAt ?? null;
  }
}
