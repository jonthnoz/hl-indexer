import { describe, expect, it } from "vitest";

import { TokenBucket, type TokenBucketDeps } from "../../src/clients/rateLimiter.js";

/** Virtual clock: sleep advances `t` so refill is deterministic. */
function virtualClock(): TokenBucketDeps & { sleeps: number[] } {
  let t = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

describe("TokenBucket", () => {
  it("serves the initial capacity without sleeping", async () => {
    const clock = virtualClock();
    const bucket = new TokenBucket(25, clock);
    await bucket.acquire(25);
    expect(clock.sleeps).toEqual([]);
  });

  it("waits ~1 token-time when empty, then proceeds", async () => {
    const clock = virtualClock();
    const bucket = new TokenBucket(25, clock);
    await bucket.acquire(25); // drain
    await bucket.acquire(1); // must wait for one token to refill
    // one token at 25/s = 40ms
    expect(clock.sleeps).toEqual([40]);
  });

  it("paces a burst beyond capacity across refills", async () => {
    const clock = virtualClock();
    const bucket = new TokenBucket(10, clock); // capacity 10
    for (let i = 0; i < 10; i += 1) await bucket.acquire(1); // drains capacity, no sleep
    expect(clock.sleeps).toEqual([]);
    await bucket.acquire(1); // 11th needs a refill
    expect(clock.sleeps.length).toBe(1);
  });

  it("throws on a demand larger than capacity", async () => {
    const clock = virtualClock();
    const bucket = new TokenBucket(5, clock);
    await expect(bucket.acquire(100)).rejects.toThrow(/capacity/);
    expect(clock.sleeps).toEqual([]);
  });

  it("admits a full burst up to capacity, then paces at rate", async () => {
    const clock = virtualClock();
    const bucket = new TokenBucket(25, clock, 25); // capacity == max batch
    await bucket.acquire(25); // full backfill batch, no wait
    expect(clock.sleeps).toEqual([]);
    await bucket.acquire(25); // second batch waits ~1s for a full refill
    expect(clock.sleeps).toEqual([1000]);
  });

  it("rejects a non-positive rate", () => {
    expect(() => new TokenBucket(0)).toThrow(/positive/);
  });

  it("rejects non-positive / non-finite token demands", async () => {
    const bucket = new TokenBucket(25, virtualClock());
    await expect(bucket.acquire(0)).rejects.toThrow(/positive/);
    await expect(bucket.acquire(-1)).rejects.toThrow(/positive/);
    await expect(bucket.acquire(Number.NaN)).rejects.toThrow(/positive/);
  });

  it("rejects a capacity below the rate", () => {
    expect(() => new TokenBucket(25, undefined, 10)).toThrow(/capacity/);
  });
});
