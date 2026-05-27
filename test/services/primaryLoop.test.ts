import { describe, expect, it, vi } from "vitest";

import type { RawBlock } from "../../src/clients/archiveClient.js";
import { PrimaryLoop, type PrimaryLoopDeps, type PrimaryTokenMap } from "../../src/services/primaryLoop.js";
import { HYPE_SYSTEM_ADDR, deriveSystemAddress } from "../../src/domain/systemAddress.js";
import type { RawEvmTx, TokenMeta } from "../../src/domain/types.js";

const RECIPIENT = "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01";

const hypeMeta: TokenMeta = { index: 150, name: "HYPE", systemAddress: HYPE_SYSTEM_ADDR, evmContract: null, evmDecimals: 18 };

function sysTx(over: Partial<RawEvmTx>): RawEvmTx {
  return {
    hash: "0xabc", type: "0x0", from: HYPE_SYSTEM_ADDR, to: RECIPIENT, value: "0xde0b6b3a7640000",
    gasPrice: "0x0", gas: "0x186a0", nonce: "0x0", input: "0x", r: "0x1", s: HYPE_SYSTEM_ADDR,
    v: "0x7f2", transactionIndex: "0x0", ...over,
  };
}

function block(number: number, txs: RawEvmTx[]): RawBlock {
  return { number: `0x${number.toString(16)}`, timestamp: "0x6650a580", transactions: txs };
}

// The loop always batches (a "batch" of one is the normal near-tip case);
// this returns the given block as a fulfilled result for every requested block.
const okBatch = (b: RawBlock) => async (blocks: number[]): Promise<PromiseSettledResult<RawBlock>[]> =>
  blocks.map(() => ({ status: "fulfilled", value: b }));

function fakeTokens(metas: TokenMeta[]): PrimaryTokenMap & { refresh: ReturnType<typeof vi.fn> } {
  const m = new Map(metas.map((t) => [t.systemAddress.toLowerCase(), t] as const));
  return {
    get: (a) => m.get(a.toLowerCase()),
    has: (a) => m.has(a.toLowerCase()),
    knownSystemAddresses: () => new Set(m.keys()),
    refresh: vi.fn(async () => false),
  };
}

function makeDeps(over: Partial<PrimaryLoopDeps> & { archive: PrimaryLoopDeps["archive"]; tokens: PrimaryLoopDeps["tokens"] }): PrimaryLoopDeps & {
  upsertPending: ReturnType<typeof vi.fn>;
  upsertUnclassified: ReturnType<typeof vi.fn>;
  advanceCursor: ReturnType<typeof vi.fn>;
  bumpPrimary: ReturnType<typeof vi.fn>;
} {
  const upsertPending = vi.fn(async () => {});
  const upsertUnclassified = vi.fn(async () => {});
  const advanceCursor = vi.fn(async () => {});
  const bumpPrimary = vi.fn(async () => {});
  return {
    readCursor: async () => null,
    upsertPending,
    upsertUnclassified,
    advanceCursor,
    bumpPrimary,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ...over,
  } as never;
}

describe("PrimaryLoop.tick", () => {
  it("processes a single forward block and advances the cursor", async () => {
    const archive = {
      getBlockNumber: async () => 1000,
      getBlockByNumber: async () => block(1000, [sysTx({})]),
      getBlocksByNumber: okBatch(block(1000, [sysTx({})])),
    };
    const deps = makeDeps({ archive, tokens: fakeTokens([hypeMeta]), readCursor: async () => 999 });
    await new PrimaryLoop(deps).tick();

    expect(deps.upsertPending).toHaveBeenCalledTimes(1);
    expect(deps.upsertPending.mock.calls[0]![0]).toMatchObject({ tokenName: "HYPE", evmBlockNumber: 1000, amountWei: 10n ** 18n });
    expect(deps.advanceCursor).toHaveBeenCalledWith(1000);
    expect(deps.bumpPrimary.mock.calls[0]![0]).toMatchObject({ primaryRpcOk: true, chainHeadBlockNumber: 1000 });
  });

  it("updates the metrics sink (head, cursor, markSuccess) on a forward block", async () => {
    const metrics = { setHead: vi.fn(), setCursor: vi.fn(), markSuccess: vi.fn() };
    const archive = {
      getBlockNumber: async () => 1000,
      getBlockByNumber: async () => block(1000, [sysTx({})]),
      getBlocksByNumber: okBatch(block(1000, [sysTx({})])),
    };
    const deps = makeDeps({ archive, tokens: fakeTokens([hypeMeta]), readCursor: async () => 999, metrics });
    await new PrimaryLoop(deps).tick();
    expect(metrics.setHead).toHaveBeenCalledWith(1000);
    expect(metrics.setCursor).toHaveBeenCalledWith(1000);
    expect(metrics.markSuccess).toHaveBeenCalled();
  });

  it("feeds detected blocks to the verifier with lag; skips blocks with no system txs", async () => {
    const maybeSample = vi.fn();
    const archive = {
      getBlockNumber: async () => 1000,
      getBlockByNumber: async () => block(1000, [sysTx({})]),
      getBlocksByNumber: okBatch(block(1000, [sysTx({})])),
    };
    const deps = makeDeps({ archive, tokens: fakeTokens([hypeMeta]), readCursor: async () => 999, verifier: { maybeSample } });
    await new PrimaryLoop(deps).tick();
    expect(maybeSample).toHaveBeenCalledTimes(1);
    expect(maybeSample.mock.calls[0]).toEqual([1000, [expect.objectContaining({ from: HYPE_SYSTEM_ADDR })], 0]);

    maybeSample.mockClear();
    const userTx = sysTx({ type: "0x2", from: RECIPIENT, gasPrice: "0x3b9aca00" });
    const archive2 = { getBlockNumber: async () => 1000, getBlockByNumber: async () => block(1000, [userTx]), getBlocksByNumber: okBatch(block(1000, [userTx])) };
    const deps2 = makeDeps({ archive: archive2, tokens: fakeTokens([hypeMeta]), readCursor: async () => 999, verifier: { maybeSample } });
    await new PrimaryLoop(deps2).tick();
    expect(maybeSample).not.toHaveBeenCalled();
  });

  it("does not let a throwing verifier abort ingestion", async () => {
    const maybeSample = vi.fn(() => {
      throw new Error("verifier boom");
    });
    const archive = {
      getBlockNumber: async () => 1000,
      getBlockByNumber: async () => block(1000, [sysTx({})]),
      getBlocksByNumber: okBatch(block(1000, [sysTx({})])),
    };
    const deps = makeDeps({ archive, tokens: fakeTokens([hypeMeta]), readCursor: async () => 999, verifier: { maybeSample } });
    await new PrimaryLoop(deps).tick();
    expect(deps.upsertPending).toHaveBeenCalledTimes(1); // ingestion proceeded
    expect(deps.advanceCursor).toHaveBeenCalledWith(1000);
  });

  it("batch-fetches and advances per block when catching up", async () => {
    const getBlocksByNumber = vi.fn(async (blocks: number[]) =>
      blocks.map((n) => ({ status: "fulfilled", value: block(n, []) }) as PromiseSettledResult<RawBlock>),
    );
    const archive = { getBlockNumber: async () => 2000, getBlockByNumber: vi.fn(async () => block(0, [])), getBlocksByNumber };
    const deps = makeDeps({ archive, tokens: fakeTokens([]), readCursor: async () => null, startBlock: 1000 });
    await new PrimaryLoop(deps).tick();

    expect(getBlocksByNumber).toHaveBeenCalledWith(Array.from({ length: 25 }, (_, i) => 1000 + i));
    expect(deps.advanceCursor).toHaveBeenCalledTimes(25);
    expect(deps.advanceCursor).toHaveBeenLastCalledWith(1024);
  });

  it("falls back to an individual fetch for a block that failed in the batch", async () => {
    const getBlockByNumber = vi.fn(async (n: number) => block(n, []));
    const getBlocksByNumber = async (blocks: number[]) =>
      blocks.map((n, i) =>
        i === 2
          ? ({ status: "rejected", reason: new Error("subcall failed") } as PromiseSettledResult<RawBlock>)
          : ({ status: "fulfilled", value: block(n, []) } as PromiseSettledResult<RawBlock>),
      );
    const archive = { getBlockNumber: async () => 2000, getBlockByNumber, getBlocksByNumber };
    const deps = makeDeps({ archive, tokens: fakeTokens([]), readCursor: async () => null, startBlock: 1000 });
    await new PrimaryLoop(deps).tick();
    // the one rejected block (1002) is re-fetched individually
    expect(getBlockByNumber).toHaveBeenCalledWith(1002, true);
    expect(deps.advanceCursor).toHaveBeenCalledTimes(25);
  });

  it("classifies a mixed block: HYPE pending, unknown-address unclassified, user tx ignored", async () => {
    const userTx = sysTx({ type: "0x2", from: RECIPIENT, gasPrice: "0x3b9aca00" });
    const unknownErc20 = sysTx({
      from: deriveSystemAddress(999), to: "0xcccccccccccccccccccccccccccccccccccccccc",
      value: "0x0", input: `0xa9059cbb${RECIPIENT.slice(2).padStart(64, "0")}${(500n).toString(16).padStart(64, "0")}`,
      transactionIndex: "0x1",
    });
    const archive = {
      getBlockNumber: async () => 1000,
      getBlockByNumber: async () => block(1000, [sysTx({}), unknownErc20, userTx]),
      getBlocksByNumber: okBatch(block(1000, [sysTx({}), unknownErc20, userTx])),
    };
    const tokens = fakeTokens([hypeMeta]);
    const deps = makeDeps({ archive, tokens, readCursor: async () => 999 });
    await new PrimaryLoop(deps).tick();

    expect(deps.upsertPending).toHaveBeenCalledTimes(1); // HYPE
    expect(deps.upsertUnclassified).toHaveBeenCalledTimes(1); // unknown system addr
    expect(deps.upsertUnclassified.mock.calls[0]![0]).toMatchObject({ reason: "unknown_system_address", receiverWallet: RECIPIENT, amountWei: 500n });
    expect(tokens.refresh).toHaveBeenCalledTimes(1); // forced once for the structural-unknown
  });

  it("skips a malformed system tx without wedging the block (cursor still advances)", async () => {
    const malformed = sysTx({ value: "0xZZ" }); // non-hex value → classify/common throws, caught + skipped
    const archive = {
      getBlockNumber: async () => 1000,
      getBlockByNumber: async () => block(1000, [malformed]),
      getBlocksByNumber: okBatch(block(1000, [malformed])),
    };
    const deps = makeDeps({ archive, tokens: fakeTokens([hypeMeta]), readCursor: async () => 999 });
    await new PrimaryLoop(deps).tick();
    expect(deps.upsertPending).not.toHaveBeenCalled();
    expect(deps.advanceCursor).toHaveBeenCalledWith(1000); // deterministic data error didn't wedge the loop
  });

  it("persists before advancing the cursor (crash-safe ordering)", async () => {
    const order: string[] = [];
    const archive = { getBlockNumber: async () => 1000, getBlockByNumber: async () => block(1000, [sysTx({})]), getBlocksByNumber: okBatch(block(1000, [sysTx({})])) };
    const deps = makeDeps({ archive, tokens: fakeTokens([hypeMeta]), readCursor: async () => 999 });
    deps.upsertPending.mockImplementation(async () => void order.push("persist"));
    deps.advanceCursor.mockImplementation(async () => {
      order.push("advance");
      throw new Error("cursor write crashed");
    });
    await expect(new PrimaryLoop(deps).tick()).rejects.toThrow(/cursor write crashed/);
    expect(order).toEqual(["persist", "advance"]); // persisted before the cursor failed
  });

  it("only force-refreshes once within the cooldown window", async () => {
    const unknown = sysTx({ from: deriveSystemAddress(999), to: "0xcccccccccccccccccccccccccccccccccccccccc", value: "0x0", input: "0x", transactionIndex: "0x0" });
    const archive = { getBlockNumber: async () => 1000, getBlockByNumber: async () => block(1000, [unknown]), getBlocksByNumber: okBatch(block(1000, [unknown])) };
    const tokens = fakeTokens([]);
    let clock = 100_000;
    const deps = makeDeps({ archive, tokens, readCursor: async () => 999, now: () => clock });
    const loop = new PrimaryLoop(deps);

    await loop.tick(); // first unknown → refresh
    clock += 10_000; // < 30s cooldown
    await loop.tick(); // no refresh
    clock += 40_000; // > 30s since last refresh
    await loop.tick(); // refresh again
    expect(tokens.refresh).toHaveBeenCalledTimes(2);
  });

  it("publishes head + liveness and does nothing when caught up", async () => {
    const archive = { getBlockNumber: async () => 1000, getBlockByNumber: vi.fn(), getBlocksByNumber: vi.fn() };
    const deps = makeDeps({ archive, tokens: fakeTokens([]), readCursor: async () => 1000 });
    await new PrimaryLoop(deps).tick();
    expect(deps.advanceCursor).not.toHaveBeenCalled();
    expect(deps.upsertPending).not.toHaveBeenCalled();
    expect(deps.bumpPrimary.mock.calls[0]![0]).toMatchObject({ primaryRpcOk: true, chainHeadBlockNumber: 1000 });
  });

  it("logs a phase line on the first tick and on backfill→live, but not per-block", async () => {
    const infos: { msg: string; meta: unknown }[] = [];
    const log = { info: (msg: string, meta: unknown) => infos.push({ msg, meta }), warn: () => {}, error: () => {} };
    let cursor: number | null = 900;
    const archive = {
      getBlockNumber: async () => 1100,
      getBlockByNumber: async (n: number) => block(n, []),
      getBlocksByNumber: async (blocks: number[]) => blocks.map((n) => ({ status: "fulfilled" as const, value: block(n, []) })),
    };
    const deps = makeDeps({ archive, tokens: fakeTokens([hypeMeta]), readCursor: async () => cursor, log });
    deps.advanceCursor.mockImplementation(async (b: number) => void (cursor = b));
    const loop = new PrimaryLoop(deps);

    await loop.tick(); // cursor 900, head 1100, lag 199 → backfill
    cursor = 1098; // next 1099, lag 1 → live
    await loop.tick();
    cursor = 990; // next 991, lag 109 — over the live boundary (25) but inside the regression hysteresis (125) → NO re-log
    await loop.tick();

    expect(infos.map((i) => i.msg)).toEqual(["backfilling", "tailing live near head"]);
    expect(infos[0]!.meta).toMatchObject({ head: 1100 });
  });
});
