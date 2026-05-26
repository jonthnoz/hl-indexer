import { describe, expect, it, vi } from 'vitest';
import { createRateLimiter, type RateLimiterOptions } from '../../src/clients/rateLimiter.js';

/** Deterministic harness: an injected clock that the (no-op) sleeper advances. */
function harness(opts: Omit<RateLimiterOptions, 'now' | 'sleep'>) {
  let nowMs = 0;
  const sleeps: number[] = [];
  const sleep = vi.fn(async (ms: number) => {
    sleeps.push(ms);
    nowMs += ms; // simulate time passing while "waiting"
  });
  const limiter = createRateLimiter({ ...opts, now: () => nowMs, sleep });
  return { limiter, sleeps, advance: (ms: number) => (nowMs += ms) };
}

describe('rateLimiter', () => {
  it('serves up to capacity without sleeping, then paces refills', async () => {
    const { limiter, sleeps } = harness({ permitsPerMin: 600, capacity: 5 }); // 0.01 permits/ms
    for (let i = 0; i < 5; i++) await limiter.acquire(1);
    expect(sleeps).toEqual([]); // all within the initial 5-permit burst
    await limiter.acquire(1); // bucket empty → wait one permit = 1 / 0.01 = 100ms
    expect(sleeps).toEqual([100]);
  });

  it('refills over elapsed time so a later acquire need not wait', async () => {
    const { limiter, sleeps, advance } = harness({ permitsPerMin: 600, capacity: 2 });
    await limiter.acquire(2); // drains to 0, no wait
    advance(200); // 200ms * 0.01 = 2 permits back
    await limiter.acquire(2);
    expect(sleeps).toEqual([]);
  });

  it('handles cost > capacity via a flexed ceiling (no deadlock)', async () => {
    const { limiter, sleeps } = harness({ permitsPerMin: 1200, capacity: 17 }); // 0.02 permits/ms
    await limiter.acquire(20); // start 17 < 20 → wait for the 3 missing permits = 3 / 0.02 = 150ms
    await limiter.acquire(20); // now ~0 → wait 20 / 0.02 = 1000ms
    expect(sleeps).toEqual([150, 1000]);
  });

  it('does not wait when capacity >= cost (HL: capacity = per-call weight)', async () => {
    const { limiter, sleeps } = harness({ permitsPerMin: 1000, capacity: 20 });
    await limiter.acquire(20); // tokens start at 20 >= 20 → no first-call wait
    expect(sleeps).toEqual([]);
  });

  it('is a no-op when permitsPerMin <= 0 (disabled / unlimited)', async () => {
    const sleep = vi.fn();
    const limiter = createRateLimiter({ permitsPerMin: 0, sleep });
    for (let i = 0; i < 50; i++) await limiter.acquire(100);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('serializes concurrent acquires (no double-spend of the same permits)', async () => {
    const { limiter, sleeps } = harness({ permitsPerMin: 600, capacity: 1 });
    await Promise.all([limiter.acquire(1), limiter.acquire(1)]);
    expect(sleeps).toEqual([100]); // first takes the lone permit; second queues and waits
  });

  it('rejects invalid cost and treats 0 as a no-op', async () => {
    const { limiter, sleeps } = harness({ permitsPerMin: 600, capacity: 5 });
    expect(() => limiter.acquire(-1)).toThrow(RangeError);
    expect(() => limiter.acquire(Number.NaN)).toThrow(RangeError);
    await limiter.acquire(0);
    expect(sleeps).toEqual([]);
  });
});
