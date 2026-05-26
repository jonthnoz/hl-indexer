import { RpcError, type EvmRpc } from '../clients/evmRpc.js';
import type { SystemTx } from '../domain/types.js';
import {
  findBlockWindow,
  type BlockTimeRpc,
  type BlockWindow,
  type BlockWindowOptions,
  type WindowContext,
} from './blockWindow.js';
import { createSystemTxsResolver } from './systemTxsResolver.js';
import { createBlockScanResolver } from './blockScanResolver.js';
import type { BlockSource } from './blockSource.js';
import type { Logger } from '../logger.js';

export interface EvmResolver {
  /** Block window likely to contain the system tx for a Core action at `timeMs`.
   * Pass a per-cycle `WindowContext` to share the cached head + header memo. */
  windowForTime(timeMs: number, context?: WindowContext): Promise<BlockWindow>;
  /** All system txs in `[fromBlock, toBlock]` (probed method, with fallback). */
  systemTxsInRange(fromBlock: number, toBlock: number): Promise<SystemTx[]>;
  /** Block timestamp in milliseconds (for `evmBlockTime`), or null if unavailable.
   * Pass the cycle's `WindowContext` to reuse headers already memoized by the window search. */
  blockTimestampMs(block: number, context?: WindowContext): Promise<number | null>;
}

export interface EvmResolverOptions {
  primaryRpc: EvmRpc;
  fallbackRpc?: EvmRpc;
  chainId: number;
  windowOpts?: BlockWindowOptions;
  logger?: Pick<Logger, 'info'>;
}

/**
 * Probe an endpoint's capability: a successful (even empty) response to
 * `eth_getSystemTxsByBlockNumber` ⇒ system_txs method; a `-32601` ⇒ block_scan.
 */
async function probeSource(rpc: EvmRpc, chainId: number): Promise<BlockSource> {
  try {
    const head = await rpc.headBlockNumber();
    await rpc.getSystemTxsByBlockNumber(head);
    return createSystemTxsResolver(rpc, chainId);
  } catch (err) {
    if (err instanceof RpcError && err.code === -32601) {
      return createBlockScanResolver(rpc);
    }
    throw err;
  }
}

/** Run `op` against the primary; on a throw, retry the fallback. Rethrow if there's no
 * fallback or both throw. Used to give windowing the same primary→fallback resilience
 * that `systemTxsInRange`/`blockTimestampMs` already have. */
async function withFallback<T>(
  primary: EvmRpc,
  fallback: EvmRpc | undefined,
  op: (rpc: EvmRpc) => Promise<T>,
): Promise<T> {
  try {
    return await op(primary);
  } catch (err) {
    if (!fallback) throw err;
    return await op(fallback);
  }
}

/** Read a header, throwing on a null result so "endpoint down" (throw) and "block
 * unreadable/pruned" (null) become one case that routes through `withFallback`. */
async function requireHeader(
  rpc: EvmRpc,
  block: number,
): Promise<{ number: number; timestamp: number }> {
  const header = await rpc.getBlockHeader(block);
  if (!header) throw new Error(`no header for block ${block}`);
  return header;
}

/** Read a block timestamp (seconds) from an RPC, or null on error/missing. */
async function safeTimestampSec(rpc: EvmRpc, block: number): Promise<number | null> {
  try {
    const header = await rpc.getBlockHeader(block);
    return header ? header.timestamp : null;
  } catch {
    return null;
  }
}

/**
 * Build a resolver that selects its method by probed capability (not block age)
 * and optionally falls back to a second endpoint per block on error.
 */
export async function createEvmResolver(opts: EvmResolverOptions): Promise<EvmResolver> {
  const primary = await probeSource(opts.primaryRpc, opts.chainId);
  const fallback = opts.fallbackRpc ? await probeSource(opts.fallbackRpc, opts.chainId) : undefined;
  opts.logger?.info('evm resolver ready (method chosen by capability probe)', {
    primaryMethod: primary.source,
    fallbackMethod: fallback?.source ?? null,
  });

  // Header reads for windowing fall back primary→fallback too (a `null` header is
  // normalized to a throw via `requireHeader`, so a pruned primary also routes to the
  // fallback). Header reads are bounded (~log₂(head) memoized probes), so no fan-out.
  const blockTimeRpc: BlockTimeRpc = {
    headBlockNumber: () =>
      withFallback(opts.primaryRpc, opts.fallbackRpc, (r) => r.headBlockNumber()),
    getBlockHeader: (b) =>
      withFallback(opts.primaryRpc, opts.fallbackRpc, (r) => requireHeader(r, b)),
  };

  return {
    windowForTime(timeMs, context) {
      return findBlockWindow(blockTimeRpc, timeMs, { ...opts.windowOpts, context });
    },

    async systemTxsInRange(fromBlock, toBlock) {
      const out: SystemTx[] = [];
      for (let block = fromBlock; block <= toBlock; block++) {
        try {
          out.push(...(await primary.enumerate(block)));
        } catch (err) {
          if (!fallback) throw err;
          out.push(...(await fallback.enumerate(block)));
        }
      }
      return out;
    },

    async blockTimestampMs(block, context) {
      // Reuse a header already probed during this cycle's window search (stored in seconds).
      const cached = context?.headerCache.get(block);
      if (cached !== undefined) return cached * 1000;
      // Null-tolerant by design (unlike windowing, which must throw to abort): an
      // unavailable block-time is non-fatal and is stored as `null`. Prefer the primary;
      // fall back if it's down (e.g. enumeration already fell back).
      let sec = await safeTimestampSec(opts.primaryRpc, block);
      if (sec === null && opts.fallbackRpc) {
        sec = await safeTimestampSec(opts.fallbackRpc, block);
      }
      if (sec === null) return null;
      context?.headerCache.set(block, sec); // memoize for any later match in the same block
      return sec * 1000;
    },
  };
}
