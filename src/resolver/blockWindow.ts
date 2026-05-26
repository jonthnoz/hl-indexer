/** Minimal RPC surface needed to map a timestamp to a block window. */
export interface BlockTimeRpc {
  headBlockNumber(): Promise<number>;
  getBlockHeader(block: number): Promise<{ number: number; timestamp: number } | null>;
}

export interface BlockWindow {
  fromBlock: number;
  toBlock: number;
  /** True when the full intended lookahead was searchable (target reached AND `toBlock`
   * not head-clamped). A `false` (near-head) window means the system tx may simply not
   * exist yet — callers must not treat a non-match as a budget-consuming failure. */
  mature: boolean;
}

/**
 * Per-resolution-cycle search state shared across `findBlockWindow` calls:
 * caches the head once and memoizes block→timestamp lookups, so searches for
 * many pending records reuse probes instead of each re-running a full search.
 */
export interface WindowContext {
  headerCache: Map<number, number>;
  head?: number;
}

export interface BlockWindowOptions {
  /** Blocks to include before the located block (clock-skew margin). */
  lookbackBlocks?: number;
  /** Blocks to include after (system tx may land a few blocks after the Core action). */
  lookaheadBlocks?: number;
  /** Optional shared per-cycle cache. */
  context?: WindowContext;
}

/** Cap to guarantee termination even on pathological input (then we've narrowed enough). */
const MAX_ITERS = 64;

/**
 * Find a small block window likely to contain the HyperEVM system tx for a Core
 * action at `targetTimeMs`. Lower-bound search for the first block whose
 * timestamp ≥ the target, widened by lookback/lookahead.
 *
 * Probe selection is by **interpolation** between the real timestamps at the
 * current bounds (HyperEVM is ~1 block/s → near-linear, so this converges in a
 * few probes). It assumes only monotonic timestamps, not a constant rate. The
 * **degenerate interval** (`tsHi <= tsLo`, e.g. equal-second/big blocks → a zero
 * denominator) falls back to the midpoint; probes are clamped to `[lo, hi-1]` to
 * guarantee progress, and a hard iteration cap falls back to pure bisection — so
 * worst-case behaviour equals plain binary search, with no division hazard.
 */
export async function findBlockWindow(
  rpc: BlockTimeRpc,
  targetTimeMs: number,
  opts: BlockWindowOptions = {},
): Promise<BlockWindow> {
  const lookback = opts.lookbackBlocks ?? 2;
  const lookahead = opts.lookaheadBlocks ?? 10;
  const targetSec = Math.floor(targetTimeMs / 1000);
  const cache = opts.context?.headerCache ?? new Map<number, number>();

  const head = opts.context?.head ?? (await rpc.headBlockNumber());
  if (opts.context && opts.context.head === undefined) opts.context.head = head;

  const tsOf = async (block: number): Promise<number> => {
    const cached = cache.get(block);
    if (cached !== undefined) return cached;
    const header = await rpc.getBlockHeader(block);
    if (!header) throw new Error(`No header for block ${block}`);
    cache.set(block, header.timestamp);
    return header.timestamp;
  };

  let lo = 1; // HyperEVM genesis is block 1.
  let hi = head;
  for (let iter = 0; lo < hi; iter++) {
    let probe: number;
    if (iter >= MAX_ITERS) {
      probe = (lo + hi) >> 1; // safety: degrade to bisection
    } else {
      const tsLo = await tsOf(lo);
      const tsHi = await tsOf(hi);
      if (tsHi <= tsLo) {
        probe = (lo + hi) >> 1; // degenerate interval / zero denominator → midpoint
      } else {
        const est = lo + Math.floor(((targetSec - tsLo) * (hi - lo)) / (tsHi - tsLo));
        probe = Math.min(hi - 1, Math.max(lo, est)); // clamp to [lo, hi-1] for progress
      }
    }
    if ((await tsOf(probe)) >= targetSec) {
      hi = probe;
    } else {
      lo = probe + 1;
    }
  }

  const located = lo; // first block with ts >= target, clamped to [1, head]
  // Mature ⇔ the located block actually reached the target time AND the full lookahead
  // fit below head (toBlock not head-clamped). tsOf(located) is a cache hit (probed above).
  const locatedTs = await tsOf(located);
  const mature = locatedTs >= targetSec && located + lookahead <= head;
  return {
    fromBlock: Math.max(1, located - lookback),
    toBlock: Math.min(head, located + lookahead),
    mature,
  };
}
