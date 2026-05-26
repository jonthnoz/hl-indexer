import { describe, expect, it, vi } from "vitest";

import { CHAIN_ID } from "../../src/config/constants.js";
import { recomputeOfficialHash } from "../../src/domain/classifier.js";
import type { RawEvmTx } from "../../src/domain/types.js";
import { HashVerifier, type HashVerifierDeps } from "../../src/services/hashVerifier.js";

const RECIPIENT = "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01";
const SYS = "0x2222222222222222222222222222222222222222";

/** Archive-convention system tx (r=0x1, s=from). */
function archiveTx(over: Partial<RawEvmTx> = {}): RawEvmTx {
  return {
    hash: "0xarchive", type: "0x0", from: SYS, to: RECIPIENT, value: "0xde0b6b3a7640000",
    gasPrice: "0x0", gas: "0x186a0", nonce: "0x0", input: "0x", r: "0x1", s: SYS,
    v: "0x7f2", transactionIndex: "0x0", ...over,
  };
}

/** Official tx for an archive tx: same payload, hash = our recompute (so an unmodified pair matches). */
function officialFor(at: RawEvmTx, over: Partial<RawEvmTx> = {}): RawEvmTx {
  return { ...at, hash: recomputeOfficialHash(at, CHAIN_ID), r: "0x0", s: "0x0", v: "0x7f1", ...over };
}

/** Flush the fire-and-forget runSample chain (a macrotask drains its microtasks). */
const drain = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

interface Deps extends HashVerifierDeps {
  bumpHashVerify: ReturnType<typeof vi.fn>;
  metric: { inc: ReturnType<typeof vi.fn> };
  log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
}

function makeDeps(over: Partial<HashVerifierDeps> = {}): Deps {
  return {
    official: over.official ?? {
      getBlockNumber: async () => 1000,
      getSystemTxsByBlockNumber: async () => [officialFor(archiveTx())],
    },
    bumpHashVerify: vi.fn(async () => {}),
    metric: { inc: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    now: over.now ?? (() => 1_000_000),
    ...over,
  } as Deps;
}

const lastBump = (deps: Deps): Record<string, unknown> =>
  deps.bumpHashVerify.mock.calls.at(-1)![0] as Record<string, unknown>;

describe("HashVerifier", () => {
  it("records ok when the official set + recomputed hashes match", async () => {
    const deps = makeDeps();
    new HashVerifier(deps).maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(deps.metric.inc).toHaveBeenCalledWith({ outcome: "ok" });
    expect(lastBump(deps)).toMatchObject({ lastOutcome: "ok", active: false, okCount: 1 });
  });

  it("surfaces a mismatch immediately on the first occurrence", async () => {
    const deps = makeDeps({
      official: {
        getBlockNumber: async () => 1000,
        getSystemTxsByBlockNumber: async () => [officialFor(archiveTx(), { value: "0xdead" })],
      },
    });
    new HashVerifier(deps).maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(deps.metric.inc).toHaveBeenCalledWith({ outcome: "mismatch" });
    expect(deps.log.error).toHaveBeenCalledWith("hash-verify mismatch", expect.anything());
    const f = lastBump(deps);
    expect(f).toMatchObject({ lastOutcome: "mismatch", active: true, consecutiveMismatches: 1, mismatchCount: 1, lastMismatchBlock: 500 });
    expect(f.firstMismatchAt).toBeInstanceOf(Date);
    expect((f.lastMismatchReasons as string[]).some((r) => r.startsWith("field:value"))).toBe(true);
  });

  it("escalates to PERSISTING once the unreconciled episode passes the duration threshold", async () => {
    let clock = 0;
    const official = {
      getBlockNumber: async () => 1000,
      getSystemTxsByBlockNumber: async () => [officialFor(archiveTx(), { value: "0xdead" })],
    };
    const deps = makeDeps({ official, now: () => clock });
    const v = new HashVerifier(deps);

    v.maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(lastBump(deps)).toMatchObject({ escalated: false, consecutiveMismatches: 1 });

    clock = 200_000; // past the 30s throttle floor AND the 3-min escalate threshold
    v.maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(lastBump(deps)).toMatchObject({ escalated: true, consecutiveMismatches: 2 });
    expect(deps.log.error).toHaveBeenCalledWith("hash-verify mismatch PERSISTING", expect.anything());
  });

  it("reconciles on the next ok: clears the active episode, preserves history", async () => {
    let clock = 0;
    let broken = true;
    const official = {
      getBlockNumber: async () => 1000,
      getSystemTxsByBlockNumber: async () => [broken ? officialFor(archiveTx(), { value: "0xdead" }) : officialFor(archiveTx())],
    };
    const deps = makeDeps({ official, now: () => clock });
    const v = new HashVerifier(deps);

    v.maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(lastBump(deps)).toMatchObject({ active: true });

    clock = 40_000; // past the 30s active throttle floor
    broken = false;
    v.maybeSample(500, [archiveTx()], 0);
    await drain();
    const f = lastBump(deps);
    expect(f).toMatchObject({ lastOutcome: "ok", active: false, escalated: false, consecutiveMismatches: 0, mismatchCount: 1, okCount: 1 });
    expect(f.firstMismatchAt).toBeNull();
    expect(deps.log.info).toHaveBeenCalledWith("hash-verify reconciled", expect.anything());
  });

  it("records lag without consuming the interval or touching the episode", async () => {
    let clock = 0;
    const getSystemTxsByBlockNumber = vi.fn(async () => [] as RawEvmTx[]);
    const deps = makeDeps({ official: { getBlockNumber: async () => 100, getSystemTxsByBlockNumber }, now: () => clock });
    const v = new HashVerifier(deps);

    v.maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(deps.metric.inc).toHaveBeenCalledWith({ outcome: "lag" });
    expect(getSystemTxsByBlockNumber).not.toHaveBeenCalled();
    expect(lastBump(deps).lastVerifyAt).toBeUndefined();

    // interval not consumed → an immediate retry samples again (head cache hit)
    v.maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(deps.metric.inc).toHaveBeenCalledTimes(2);
  });

  it("records rpc_error when the official set fetch throws", async () => {
    const deps = makeDeps({
      official: {
        getBlockNumber: async () => 1000,
        getSystemTxsByBlockNumber: async () => {
          throw new Error("boom");
        },
      },
    });
    new HashVerifier(deps).maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(deps.metric.inc).toHaveBeenCalledWith({ outcome: "rpc_error" });
    expect(deps.log.warn).toHaveBeenCalled();
    expect(lastBump(deps).lastVerifyAt).toBeUndefined();
  });

  it("classifies a malformed official payload as rpc_error (not a crash, not a mismatch)", async () => {
    const deps = makeDeps({
      official: {
        getBlockNumber: async () => 1000,
        // Missing `hash` → compare()'s `ot.hash.toLowerCase()` throws; must be
        // caught inside runSample and surfaced as rpc_error, not escape.
        getSystemTxsByBlockNumber: async () => [{ ...officialFor(archiveTx()), hash: undefined as unknown as string }],
      },
    });
    new HashVerifier(deps).maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(deps.metric.inc).toHaveBeenCalledWith({ outcome: "rpc_error" });
    expect(deps.metric.inc).not.toHaveBeenCalledWith({ outcome: "mismatch" });
    expect(deps.bumpHashVerify).toHaveBeenCalled(); // outcome path ran, not the crash guard
  });

  it("skips backfill (lag beyond the live window) without any official call", async () => {
    const getBlockNumber = vi.fn(async () => 1000);
    const deps = makeDeps({ official: { getBlockNumber, getSystemTxsByBlockNumber: vi.fn() } });
    new HashVerifier(deps).maybeSample(500, [archiveTx()], 1000);
    await drain();
    expect(getBlockNumber).not.toHaveBeenCalled();
    expect(deps.metric.inc).not.toHaveBeenCalled();
  });

  it("skips an empty tx list", async () => {
    const getBlockNumber = vi.fn(async () => 1000);
    const deps = makeDeps({ official: { getBlockNumber, getSystemTxsByBlockNumber: vi.fn() } });
    new HashVerifier(deps).maybeSample(500, [], 0);
    await drain();
    expect(getBlockNumber).not.toHaveBeenCalled();
  });

  it("throttles a second live sample within the normal interval", async () => {
    let clock = 0;
    const getSystemTxsByBlockNumber = vi.fn(async () => [officialFor(archiveTx())]);
    const deps = makeDeps({ official: { getBlockNumber: async () => 1000, getSystemTxsByBlockNumber }, now: () => clock });
    const v = new HashVerifier(deps);

    v.maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(getSystemTxsByBlockNumber).toHaveBeenCalledTimes(1);

    clock = 100_000; // < 600_000 normal interval
    v.maybeSample(501, [archiveTx()], 0);
    await drain();
    expect(getSystemTxsByBlockNumber).toHaveBeenCalledTimes(1);
  });

  it("single-flights: ignores a second sample while one is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const getSystemTxsByBlockNumber = vi.fn(async () => {
      await gate;
      return [officialFor(archiveTx())];
    });
    const deps = makeDeps({ official: { getBlockNumber: async () => 1000, getSystemTxsByBlockNumber } });
    const v = new HashVerifier(deps);

    v.maybeSample(500, [archiveTx()], 0);
    await drain(); // first sample is now parked on `gate`
    v.maybeSample(500, [archiveTx()], 0);
    await drain();
    expect(getSystemTxsByBlockNumber).toHaveBeenCalledTimes(1);

    release();
    await drain();
  });
});
