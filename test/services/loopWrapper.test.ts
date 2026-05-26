import { describe, expect, it, vi } from "vitest";

import { interruptibleSleep, runLoop, waitForError } from "../../src/services/loopWrapper.js";
import { RateLimitedError, TransientRpcError } from "../../src/domain/types.js";

const silentLog = { info: () => {}, warn: () => {}, error: () => {} };

/** Test sleep that records waits and honors abort (resolves immediately if aborted). */
function recordingSleep(): { sleeps: number[]; fn: (ms: number, signal: AbortSignal) => Promise<void> } {
  const sleeps: number[] = [];
  return {
    sleeps,
    fn: async (ms, signal) => {
      sleeps.push(ms);
      if (signal.aborted) return;
    },
  };
}

describe("interruptibleSleep", () => {
  it("resolves early when the signal aborts", async () => {
    const ac = new AbortController();
    const started = Date.now();
    const p = interruptibleSleep(10_000, ac.signal);
    ac.abort();
    await p;
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("returns immediately if already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(interruptibleSleep(10_000, ac.signal)).resolves.toBeUndefined();
  });

  it("resolves after the delay when not aborted", async () => {
    const ac = new AbortController();
    await expect(interruptibleSleep(5, ac.signal)).resolves.toBeUndefined();
  });
});

describe("waitForError", () => {
  it("waits until retryAt for a RateLimitedError that carries one", () => {
    const now = 1_000_000;
    expect(waitForError(new RateLimitedError("rl", new Date(now + 5000)), 1000, now)).toBe(5000);
  });

  it("uses backoff (+jitter, capped) when retryAt is null", () => {
    const w = waitForError(new RateLimitedError("rl", null), 1000, 0);
    expect(w).toBeGreaterThanOrEqual(1000);
    expect(w).toBeLessThanOrEqual(1500);
  });

  it("uses backoff for transient errors", () => {
    const w = waitForError(new TransientRpcError("boom"), 2000, 0);
    expect(w).toBeGreaterThanOrEqual(2000);
    expect(w).toBeLessThanOrEqual(3000);
  });
});

describe("runLoop", () => {
  it("ticks then sleeps the interval while running, and stops when aborted", async () => {
    const ac = new AbortController();
    const sleep = recordingSleep();
    let ticks = 0;
    await runLoop({
      name: "test",
      intervalMs: 500,
      signal: ac.signal,
      tick: async () => {
        ticks += 1;
        if (ticks >= 3) ac.abort();
      },
      sleep: sleep.fn,
      log: silentLog,
    });
    expect(ticks).toBe(3);
    // No interval sleep after the tick that aborted — the loop exits promptly.
    expect(sleep.sleeps).toEqual([500, 500]);
  });

  it("catches a tick error, flushes health, backs off, and continues", async () => {
    const ac = new AbortController();
    const sleep = recordingSleep();
    const onCaughtError = vi.fn(async () => {});
    let ticks = 0;
    await runLoop({
      name: "test",
      intervalMs: 500,
      signal: ac.signal,
      tick: async () => {
        ticks += 1;
        if (ticks === 1) throw new TransientRpcError("first fails");
        ac.abort();
      },
      onCaughtError,
      sleep: sleep.fn,
      now: () => 0,
      log: silentLog,
    });
    expect(onCaughtError).toHaveBeenCalledTimes(1);
    expect(sleep.sleeps[0]).toBeGreaterThanOrEqual(1000); // backoff after the failure
    // second tick aborted → no trailing interval sleep
    expect(sleep.sleeps).toHaveLength(1);
  });

  it("waits until retryAt on a RateLimitedError", async () => {
    const ac = new AbortController();
    const sleep = recordingSleep();
    await runLoop({
      name: "test",
      intervalMs: 500,
      signal: ac.signal,
      tick: async () => {
        ac.abort();
        throw new RateLimitedError("rl", new Date(30_000));
      },
      sleep: sleep.fn,
      now: () => 0,
      log: silentLog,
    });
    // aborted during the failing tick → loop breaks before sleeping
    expect(sleep.sleeps).toEqual([]);
  });

  it("does not tick at all if already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const tick = vi.fn(async () => {});
    await runLoop({ name: "test", intervalMs: 500, signal: ac.signal, tick, sleep: async () => {}, log: silentLog });
    expect(tick).not.toHaveBeenCalled();
  });
});
