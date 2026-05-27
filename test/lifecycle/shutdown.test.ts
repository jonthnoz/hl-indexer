import { afterEach, describe, expect, it, vi } from "vitest";

import { shutdownGraceful } from "../../src/lifecycle/shutdown.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("shutdownGraceful", () => {
  it("runs steps in order, flushes, then exits 0", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    await shutdownGraceful(
      [
        async () => void order.push("a"),
        async () => void order.push("b"),
      ],
      { exit, flush: async () => void order.push("flush") },
    );
    expect(order).toEqual(["a", "b", "flush"]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("logs a failing step but continues and still exits 0", async () => {
    const exit = vi.fn();
    const second = vi.fn(async () => {});
    await shutdownGraceful(
      [
        async () => {
          throw new Error("boom");
        },
        second,
      ],
      { exit, flush: async () => {} },
    );
    expect(second).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("disarms the failsafe so it never fires after a clean shutdown", async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const write = vi.fn();
    await shutdownGraceful([async () => {}], { exit, write, flush: async () => {}, deadlineMs: 50 });
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);

    vi.advanceTimersByTime(1000); // well past the deadline
    expect(write).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledTimes(1); // no exit(1) from a stale timer
  });

  it("fires the failsafe via the injected exit/write when a step hangs", async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const write = vi.fn();
    void shutdownGraceful([() => new Promise<void>(() => {})], { exit, write, deadlineMs: 50 });
    vi.advanceTimersByTime(50);
    expect(write).toHaveBeenCalledWith("shutdown deadline exceeded\n");
    expect(exit).toHaveBeenCalledWith(1);
  });
});
