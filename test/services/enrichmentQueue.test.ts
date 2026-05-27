import { Types } from "mongoose";
import { describe, expect, it } from "vitest";

import { EnrichmentQueue } from "../../src/services/enrichmentQueue.js";

const id = () => new Types.ObjectId();

describe("EnrichmentQueue", () => {
  it("dequeues in FIFO order", () => {
    const q = new EnrichmentQueue();
    const [a, b, c] = [id(), id(), id()];
    q.enqueue(a);
    q.enqueue(b);
    q.enqueue(c);
    expect(q.dequeue()?.equals(a)).toBe(true);
    expect(q.dequeue()?.equals(b)).toBe(true);
    expect(q.dequeue()?.equals(c)).toBe(true);
    expect(q.dequeue()).toBeNull();
  });

  it("dedups an id already queued or in flight", () => {
    const q = new EnrichmentQueue();
    const a = id();
    expect(q.enqueue(a)).toBe(true);
    expect(q.enqueue(a)).toBe(false); // still queued
    expect(q.getDepth()).toBe(1);
    q.dequeue(); // in flight (not released)
    expect(q.enqueue(a)).toBe(false); // still tracked
    q.release(a);
    expect(q.enqueue(a)).toBe(true); // released → can re-enqueue
  });

  it("skips enqueue at capacity (skipped ids stay un-tracked, re-enqueueable after a dequeue)", () => {
    const q = new EnrichmentQueue(2); // maxDepth = 2
    const [a, b, c] = [id(), id(), id()];
    expect(q.enqueue(a)).toBe(true);
    expect(q.enqueue(b)).toBe(true);
    expect(q.enqueue(c)).toBe(false); // full — skipped, not tracked
    expect(q.getDepth()).toBe(2);
    q.dequeue(); // frees a slot
    expect(q.enqueue(c)).toBe(true); // c was never poisoned
  });

  it("reports depth and oldest-enqueued-at", () => {
    const q = new EnrichmentQueue();
    expect(q.getDepth()).toBe(0);
    expect(q.getOldestEnqueuedAt()).toBeNull();
    q.enqueue(id());
    q.enqueue(id());
    expect(q.getDepth()).toBe(2);
    expect(q.getOldestEnqueuedAt()).toBeInstanceOf(Date);
  });
});
