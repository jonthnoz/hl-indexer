import { describe, expect, it, vi } from 'vitest';
import { findBlockWindow, type WindowContext } from '../../src/resolver/blockWindow.js';

// Synthetic near-linear chain: block b has timestamp 1000 + 2*b seconds (2s blocks), head = 100.
const HEAD = 100;
const makeRpc = () => ({
  headBlockNumber: vi.fn(async () => HEAD),
  getBlockHeader: vi.fn(async (b: number) => ({ number: b, timestamp: 1000 + 2 * b })),
});

describe('findBlockWindow', () => {
  it('locates the first block at/after the target time and returns a window around it', async () => {
    const rpc = makeRpc();
    // target ts = 1100s → block 50 (1000 + 2*50).
    const win = await findBlockWindow(rpc, 1_100_000, { lookbackBlocks: 2, lookaheadBlocks: 5 });
    expect(win).toEqual({ fromBlock: 48, toBlock: 55, mature: true }); // deep target, full lookahead fits
  });

  it('clamps to head and marks immature when the target is in the future', async () => {
    const rpc = makeRpc();
    const win = await findBlockWindow(rpc, 9_999_999_000, {
      lookbackBlocks: 2,
      lookaheadBlocks: 5,
    });
    expect(win.toBlock).toBe(HEAD);
    expect(win.fromBlock).toBe(HEAD - 2);
    expect(win.mature).toBe(false); // located clamped to head, target time not reached
  });

  it('marks a future target immature even with lookaheadBlocks: 0', async () => {
    const rpc = makeRpc();
    // located === head but tsOf(head) < target → not mature, despite located + 0 <= head.
    const win = await findBlockWindow(rpc, 9_999_999_000, {
      lookbackBlocks: 0,
      lookaheadBlocks: 0,
    });
    expect(win).toEqual({ fromBlock: HEAD, toBlock: HEAD, mature: false });
  });

  it('clamps fromBlock to >= 1 near genesis', async () => {
    const rpc = makeRpc();
    const win = await findBlockWindow(rpc, 0, { lookbackBlocks: 5, lookaheadBlocks: 3 });
    expect(win.fromBlock).toBe(1);
  });

  it('never reads block 0 (genesis is block 1; the real RPC rejects block 0)', async () => {
    const rpc = {
      headBlockNumber: vi.fn(async () => HEAD),
      getBlockHeader: vi.fn(async (b: number) => {
        if (b === 0) throw new Error('invalid block height: 0');
        return { number: b, timestamp: 1000 + 2 * b };
      }),
    };
    const win = await findBlockWindow(rpc, 1_100_000, { lookbackBlocks: 2, lookaheadBlocks: 5 });
    expect(win).toEqual({ fromBlock: 48, toBlock: 55, mature: true });
    expect(rpc.getBlockHeader.mock.calls.map((c) => c[0])).not.toContain(0);
  });

  it('uses few header lookups via interpolation (≪ linear)', async () => {
    const rpc = makeRpc();
    await findBlockWindow(rpc, 1_100_000, { lookbackBlocks: 0, lookaheadBlocks: 0 });
    expect(rpc.getBlockHeader.mock.calls.length).toBeLessThan(12);
  });

  it('reuses a per-cycle WindowContext (cached head + memoized headers) across calls', async () => {
    const rpc = makeRpc();
    const ctx: WindowContext = { headerCache: new Map() };
    await findBlockWindow(rpc, 1_100_000, { lookbackBlocks: 0, lookaheadBlocks: 0, context: ctx });
    const afterFirst = rpc.getBlockHeader.mock.calls.length;
    const headCalls = rpc.headBlockNumber.mock.calls.length;
    // A nearby target should hit the memo for shared probes and not re-fetch head.
    await findBlockWindow(rpc, 1_102_000, { lookbackBlocks: 0, lookaheadBlocks: 0, context: ctx });
    expect(rpc.headBlockNumber.mock.calls.length).toBe(headCalls); // head cached in context
    expect(rpc.getBlockHeader.mock.calls.length - afterFirst).toBeLessThan(afterFirst);
  });

  describe('degenerate intervals (equal timestamps — the zero-denominator guard)', () => {
    const constRpc = () => ({
      headBlockNumber: vi.fn(async () => HEAD),
      getBlockHeader: vi.fn(async (b: number) => ({ number: b, timestamp: 5 })), // every block ts=5
    });

    it('returns the lower bound without NaN/divide-by-zero when all timestamps are equal', async () => {
      const win = await findBlockWindow(constRpc(), 5_000, {
        lookbackBlocks: 0,
        lookaheadBlocks: 0,
      });
      expect(win).toEqual({ fromBlock: 1, toBlock: 1, mature: true }); // first block with ts >= 5 (genesis floor)
    });

    it('clamps to head when the target exceeds a flat timestamp series', async () => {
      const win = await findBlockWindow(constRpc(), 6_000, {
        lookbackBlocks: 0,
        lookaheadBlocks: 0,
      });
      expect(win).toEqual({ fromBlock: HEAD, toBlock: HEAD, mature: false });
    });
  });
});
