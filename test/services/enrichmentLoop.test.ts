import { Types } from "mongoose";
import { describe, expect, it, vi } from "vitest";

import { HL_LOOKAHEAD_MS, HL_LOOKBACK_MS } from "../../src/config/constants.js";
import type { TokenLookup } from "../../src/domain/classifier.js";
import { deriveSystemAddress } from "../../src/domain/systemAddress.js";
import { RateLimitedError, TransientRpcError, type HlLedgerRecord, type TokenMeta } from "../../src/domain/types.js";
import { EnrichmentQueue } from "../../src/services/enrichmentQueue.js";
import { EnrichmentState } from "../../src/services/enrichmentState.js";
import { processEvent, runEnrichmentLoop, type EnrichmentDeps } from "../../src/services/enrichmentLoop.js";
import type { EnrichmentTarget } from "../../src/repositories/transfers.js";

const SYS = deriveSystemAddress(1);
const WALLET = "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01";
const TS = new Date("2026-05-22T10:00:00Z");

const tokenMeta: TokenMeta = { index: 1, name: "PURR", systemAddress: SYS, evmContract: "0xc", evmDecimals: 6 };
const tokens: TokenLookup = { get: (a) => (a.toLowerCase() === SYS ? tokenMeta : undefined), has: (a) => a.toLowerCase() === SYS };

function target(over: Partial<EnrichmentTarget> = {}): EnrichmentTarget {
  return {
    _id: new Types.ObjectId(),
    status: "pending_hl",
    enrichAttempts: 0,
    evmBlockNumber: 1000,
    evmTransactionIndex: 0,
    evmTimestamp: TS,
    evmTxHash: "0xtx",
    receiverWallet: WALLET,
    tokenSystemAddress: SYS,
    tokenName: "PURR",
    amountWei: "1000000", // 1.0 at 6 decimals
    ...over,
  };
}

function candidate(over: Partial<HlLedgerRecord["delta"]> = {}, hash = "0xhl1"): HlLedgerRecord {
  return { hash, time: TS.getTime(), delta: { type: "send", user: WALLET, destination: SYS, token: "PURR", amount: "1.0", ...over } };
}

function makeDeps(over: Partial<EnrichmentDeps> = {}): EnrichmentDeps & {
  updateStatusMatched: ReturnType<typeof vi.fn>;
  incEnrichAttempts: ReturnType<typeof vi.fn>;
  setEnrichFailed: ReturnType<typeof vi.fn>;
  bumpEnrichment: ReturnType<typeof vi.fn>;
  incMatched: ReturnType<typeof vi.fn>;
  incEnrichFailed: ReturnType<typeof vi.fn>;
} {
  const queue = over.queue ?? new EnrichmentQueue();
  return {
    queue,
    state: over.state ?? new EnrichmentState(),
    tokens,
    hlInfo: over.hlInfo ?? { userNonFundingLedgerUpdates: async () => [candidate()] },
    getEnrichmentTarget: over.getEnrichmentTarget ?? (async () => target()),
    findSweepablePending: over.findSweepablePending ?? (async () => []),
    findCollisionPeers: over.findCollisionPeers ?? (async () => [{ evmBlockNumber: 1000, evmTransactionIndex: 0 } as never]),
    findClaimedHashes: over.findClaimedHashes ?? (async () => new Set()),
    updateStatusMatched: vi.fn(async () => {}),
    incEnrichAttempts: vi.fn(async () => {}),
    setEnrichFailed: vi.fn(async () => {}),
    bumpEnrichment: vi.fn(async () => {}),
    incMatched: vi.fn(),
    incEnrichFailed: vi.fn(),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    now: over.now ?? (() => 1_700_000_000_000),
    ...over,
  } as never;
}

describe("processEvent", () => {
  it("matches and finalises, always bumping the heartbeat", async () => {
    const id = new Types.ObjectId();
    const row = target({ _id: id });
    const deps = makeDeps({ getEnrichmentTarget: async () => row });
    await processEvent(deps, id);
    expect(deps.updateStatusMatched).toHaveBeenCalledTimes(1);
    expect(deps.updateStatusMatched.mock.calls[0]![1]).toMatchObject({ hlTxHash: "0xhl1", senderWallet: WALLET });
    expect(deps.incMatched).toHaveBeenCalledTimes(1);
    expect(deps.bumpEnrichment).toHaveBeenCalled();
  });

  it("queries the HL + peer windows with a forward lookahead on endTime (Core can be timestamped just past the second-truncated evmTimestamp)", async () => {
    let hlQ: { startTime: number; endTime: number } | null = null;
    let peerEnd: number | null = null;
    const deps = makeDeps({
      hlInfo: { userNonFundingLedgerUpdates: async (q) => { hlQ = q; return [candidate()]; } },
      findCollisionPeers: async (q) => { peerEnd = q.endTime.getTime(); return [{ evmBlockNumber: 1000, evmTransactionIndex: 0 } as never]; },
    });
    await processEvent(deps, new Types.ObjectId());
    expect(hlQ!.startTime).toBe(TS.getTime() - HL_LOOKBACK_MS);
    expect(hlQ!.endTime).toBe(TS.getTime() + HL_LOOKAHEAD_MS);
    expect(peerEnd).toBe(TS.getTime() + HL_LOOKAHEAD_MS);
  });

  it("consumes a retry slot on no-match (partial)", async () => {
    const id = new Types.ObjectId();
    const deps = makeDeps({
      getEnrichmentTarget: async () => target({ _id: id, enrichAttempts: 0 }),
      // 2 peers, 1 candidate → partial_hl
      findCollisionPeers: async () => [
        { evmBlockNumber: 999, evmTransactionIndex: 0 } as never,
        { evmBlockNumber: 1000, evmTransactionIndex: 0 } as never,
      ],
    });
    await processEvent(deps, id);
    expect(deps.incEnrichAttempts).toHaveBeenCalledTimes(1);
    expect(deps.setEnrichFailed).not.toHaveBeenCalled();
  });

  it("transitions to enrich_failed on the final attempt", async () => {
    const id = new Types.ObjectId();
    const deps = makeDeps({
      getEnrichmentTarget: async () => target({ _id: id, enrichAttempts: 4 }), // 4+1 = 5 = MAX
      findCollisionPeers: async () => [
        { evmBlockNumber: 999, evmTransactionIndex: 0 } as never,
        { evmBlockNumber: 1000, evmTransactionIndex: 0 } as never,
      ],
    });
    await processEvent(deps, id);
    expect(deps.setEnrichFailed).toHaveBeenCalledTimes(1);
    expect(deps.incEnrichFailed).toHaveBeenCalledTimes(1);
    expect(deps.incEnrichAttempts).not.toHaveBeenCalled();
  });

  it("429 carve-out: pauses via hlInfoNotBeforeAt, consumes no slot", async () => {
    const id = new Types.ObjectId();
    const state = new EnrichmentState();
    const retryAt = new Date(1_700_000_045_000);
    const deps = makeDeps({
      state,
      getEnrichmentTarget: async () => target({ _id: id }),
      hlInfo: {
        userNonFundingLedgerUpdates: async () => {
          throw new RateLimitedError("429", retryAt);
        },
      },
    });
    await processEvent(deps, id);
    expect(state.hlInfoNotBeforeAt).toBe(retryAt.getTime());
    expect(deps.incEnrichAttempts).not.toHaveBeenCalled();
    expect(deps.setEnrichFailed).not.toHaveBeenCalled();
    expect(deps.updateStatusMatched).not.toHaveBeenCalled();
  });

  it("429 without Retry-After: pauses for the default window", async () => {
    const id = new Types.ObjectId();
    const state = new EnrichmentState();
    const now = 1_700_000_000_000;
    const deps = makeDeps({
      state,
      now: () => now,
      getEnrichmentTarget: async () => target({ _id: id }),
      hlInfo: {
        userNonFundingLedgerUpdates: async () => {
          throw new RateLimitedError("429", null);
        },
      },
    });
    await processEvent(deps, id);
    expect(state.hlInfoNotBeforeAt).toBe(now + 30_000);
  });

  it("consumes a slot on a transient HL error", async () => {
    const id = new Types.ObjectId();
    const deps = makeDeps({
      getEnrichmentTarget: async () => target({ _id: id }),
      hlInfo: {
        userNonFundingLedgerUpdates: async () => {
          throw new TransientRpcError("timeout");
        },
      },
    });
    await processEvent(deps, id);
    expect(deps.incEnrichAttempts).toHaveBeenCalledTimes(1);
  });

  it("defers (no slot) on an hlTxHash claim conflict", async () => {
    const id = new Types.ObjectId();
    const deps = makeDeps({
      getEnrichmentTarget: async () => target({ _id: id }),
      updateStatusMatched: vi.fn(async () => {
        throw Object.assign(new Error("E11000"), { code: 11000, keyPattern: { hlTxHash: 1 } });
      }),
    });
    await processEvent(deps, id);
    expect(deps.incEnrichAttempts).not.toHaveBeenCalled();
    expect(deps.setEnrichFailed).not.toHaveBeenCalled();
  });

  it("marks enrich_failed immediately on a pending_hl row missing decoded fields", async () => {
    const id = new Types.ObjectId();
    const { receiverWallet: _omit, ...malformed } = target({ _id: id }); // omit a required decoded field
    const deps = makeDeps({ getEnrichmentTarget: async () => malformed as EnrichmentTarget });
    await processEvent(deps, id);
    expect(deps.setEnrichFailed).toHaveBeenCalledTimes(1);
    expect(deps.setEnrichFailed.mock.calls[0]![1]).toContain("invariant");
    expect(deps.incEnrichAttempts).not.toHaveBeenCalled();
    expect(deps.updateStatusMatched).not.toHaveBeenCalled();
    expect(deps.bumpEnrichment).toHaveBeenCalled();
  });

  it("skips a row that is no longer pending_hl", async () => {
    const id = new Types.ObjectId();
    const deps = makeDeps({ getEnrichmentTarget: async () => target({ _id: id, status: "matched" }) });
    await processEvent(deps, id);
    expect(deps.updateStatusMatched).not.toHaveBeenCalled();
    expect(deps.incEnrichAttempts).not.toHaveBeenCalled();
    expect(deps.bumpEnrichment).toHaveBeenCalled(); // heartbeat still bumped
  });

  it("releases the id from the queue after processing", async () => {
    const id = new Types.ObjectId();
    const queue = new EnrichmentQueue();
    queue.enqueue(id);
    queue.dequeue(); // in flight
    const deps = makeDeps({ queue, getEnrichmentTarget: async () => target({ _id: id }) });
    await processEvent(deps, id);
    expect(queue.enqueue(id)).toBe(true); // released → re-enqueue allowed
  });
});

describe("runEnrichmentLoop (folded sweeper)", () => {
  it("runs the sweep as the enqueue phase of the tick", async () => {
    const controller = new AbortController();
    const id = new Types.ObjectId();
    const queue = new EnrichmentQueue();
    const enqueueSpy = vi.spyOn(queue, "enqueue");
    const findSweepablePending = vi.fn(async () => [id]);
    const deps = makeDeps({
      queue,
      findSweepablePending,
      getEnrichmentTarget: async () => null, // the drained id is a no-op
      sleep: async () => {
        controller.abort();
      },
    });
    await runEnrichmentLoop(deps, controller.signal);
    expect(findSweepablePending).toHaveBeenCalled();
    expect(enqueueSpy).toHaveBeenCalledWith(id);
  });

  it("rate-limits the sweep to SWEEP_INTERVAL_MS across ticks", async () => {
    const controller = new AbortController();
    let clock = 1_700_000_000_000;
    let ticks = 0;
    const findSweepablePending = vi.fn(async () => []);
    const deps = makeDeps({
      findSweepablePending,
      now: () => clock,
      getEnrichmentTarget: async () => null,
      sleep: async () => {
        ticks += 1;
        if (ticks >= 2) controller.abort();
        clock += 1_000; // < SWEEP_INTERVAL_MS (5_000)
      },
    });
    await runEnrichmentLoop(deps, controller.signal);
    expect(findSweepablePending).toHaveBeenCalledTimes(1); // tick 1 swept; tick 2 within the floor
  });

  it("catches a throwing sweep, logs it, and keeps the loop alive (heartbeat bumps)", async () => {
    const controller = new AbortController();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deps = makeDeps({
      log,
      findSweepablePending: async () => {
        throw new Error("sweep boom");
      },
      sleep: async () => {
        controller.abort();
      },
    });
    await runEnrichmentLoop(deps, controller.signal);
    expect(log.error).toHaveBeenCalled(); // sweep failure surfaced
    expect(deps.bumpEnrichment).toHaveBeenCalled(); // loop survived → heartbeat bumped
  });

  it("drains a queued id after abort: processes it and releases it", async () => {
    const controller = new AbortController();
    controller.abort(); // already aborted → main loop skipped, straight to the drain
    const id = new Types.ObjectId();
    const queue = new EnrichmentQueue();
    queue.enqueue(id);
    const deps = makeDeps({ queue });
    await runEnrichmentLoop(deps, controller.signal);
    expect(deps.updateStatusMatched).toHaveBeenCalledTimes(1); // the queued id was drained + matched
    expect(queue.getDepth()).toBe(0); // released
  });

  it("drain respects the rate-limit gate: leaves the id queued while paused", async () => {
    const controller = new AbortController();
    controller.abort();
    const id = new Types.ObjectId();
    const queue = new EnrichmentQueue();
    queue.enqueue(id);
    const state = new EnrichmentState();
    state.hlInfoNotBeforeAt = 1_700_000_000_001; // > the fixed now → drain pauses
    const deps = makeDeps({ queue, state });
    await runEnrichmentLoop(deps, controller.signal);
    expect(deps.updateStatusMatched).not.toHaveBeenCalled();
    expect(queue.getDepth()).toBe(1); // not drained while paused
  });

  it("bumps the heartbeat on the top-level catch path (loop alive, observing failure)", async () => {
    const controller = new AbortController();
    const queue = new EnrichmentQueue();
    // Throw once (a transient failure); the spy then falls back to the real
    // empty-queue dequeue so the shutdown drain exits cleanly.
    vi.spyOn(queue, "dequeue").mockImplementationOnce(() => {
      throw new Error("dequeue boom");
    });
    const deps = makeDeps({
      queue,
      findSweepablePending: async () => [],
      sleep: async () => {
        controller.abort();
      },
    });
    await runEnrichmentLoop(deps, controller.signal);
    // bootstrap bump + catch-path bump.
    expect(deps.bumpEnrichment.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
