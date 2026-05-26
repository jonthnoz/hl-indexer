import { matchPendingToSystemTxs, type PendingMatchInput } from '../domain/matcher.js';
import type { SystemTx } from '../domain/types.js';
import type { WindowContext } from '../resolver/blockWindow.js';
import {
  findPending,
  findUsedEvmHashes,
  incrementResolveAttempt,
  markMatched,
  markUnresolved,
} from '../persistence/transferRepository.js';
import type { EvmResolver } from '../resolver/evmResolver.js';
import type { Logger } from '../logger.js';

type LogSink = Pick<Logger, 'warn'>;

export interface ResolutionDeps {
  resolver: EvmResolver;
  /** Retry budget; a pending record is retired to `unresolved` once attempts reach this. */
  maxAttempts: number;
  /** Max pending records to process per cycle. */
  limit?: number;
  /** Optional sink for per-record diagnostics (e.g. retiring corrupt data). */
  logger?: LogSink;
}

export interface ResolutionResult {
  matched: number;
  unresolved: number;
  stillPending: number;
}

/**
 * Resolve pending transfers against HyperEVM system transactions.
 *
 * Gathers system txs across each pending record's block window, excludes any
 * EVM tx already used by a matched record (no cross-cycle reuse), runs the
 * collision-aware matcher, then marks records matched / increments their retry
 * budget / retires them to `unresolved`.
 */
export async function runResolutionCycle(deps: ResolutionDeps): Promise<ResolutionResult> {
  // Oldest `hlTime` first, bounded by `limit`; a record leaves this queue only by being
  // matched or retired to `unresolved` (after `maxAttempts`, or immediately if corrupt).
  const pendingDocs = await findPending(deps.limit ?? 200);
  if (pendingDocs.length === 0) return { matched: 0, unresolved: 0, stillPending: 0 };

  // One shared search cache for the whole cycle (cached head + memoized headers),
  // so per-record window lookups reuse probes instead of each doing a full search.
  const windowCtx: WindowContext = { headerCache: new Map() };

  // Compute each record's own window once; attach it for per-record candidate scoping.
  // Record-local corruption (unparseable amount) retires the record immediately and
  // permanently. Infrastructure errors (RPC/header) propagate and abort the cycle before
  // the matching/attempt-increment phase, so an outage never burns a healthy record's
  // retry budget (corrupt records may already have been retired earlier in the loop).
  const inputs: PendingMatchInput[] = [];
  const blocks = new Set<number>();
  const terminal = new Set<string>(); // retired this cycle for permanent (record-local) failure
  const immature = new Set<string>(); // window not fully searchable yet (system tx may not exist)
  for (const d of pendingDocs) {
    // Parse the sole record-local field first: a corrupt amount can never resolve, so
    // retire it now — zero RPC, and it stops wedging the oldest-first queue.
    let amountWei: bigint;
    try {
      amountWei = BigInt(d.amountWei);
    } catch (error) {
      deps.logger?.warn('resolution: retiring record with unparseable amountWei', {
        hlTxHash: d.hlTxHash,
        amountWei: d.amountWei,
        error: String(error),
      });
      await markUnresolved(d.hlTxHash);
      terminal.add(d.hlTxHash);
      continue;
    }
    const win = await deps.resolver.windowForTime(d.hlTime.getTime(), windowCtx);
    if (!win.mature) immature.add(d.hlTxHash); // a non-match here isn't a real miss yet
    for (let b = win.fromBlock; b <= win.toBlock; b++) blocks.add(b);
    inputs.push({
      hlTxHash: d.hlTxHash,
      hlTime: d.hlTime.getTime(),
      recipient: d.receiver,
      assetKey: d.isNative ? 'native' : (d.evmContract ?? 'native'),
      amountWei,
      expectedFrom: d.hlDestination,
      fromBlock: win.fromBlock,
      toBlock: win.toBlock,
    });
  }
  const byPosition = new Map<string, SystemTx>();
  for (const block of blocks) {
    for (const tx of await deps.resolver.systemTxsInRange(block, block)) {
      byPosition.set(`${tx.blockNumber}:${tx.txIndex}`, tx);
    }
  }
  let candidates = [...byPosition.values()];

  const used = await findUsedEvmHashes(candidates.map((t) => t.nanorethHash));
  candidates = candidates.filter((t) => !used.has(t.nanorethHash.toLowerCase()));

  const assignments = matchPendingToSystemTxs(inputs, candidates);
  const assigned = new Set<string>();
  for (const a of assignments) {
    const ts = await deps.resolver.blockTimestampMs(a.systemTx.blockNumber, windowCtx);
    await markMatched(a.hlTxHash, {
      evmTxHash: a.systemTx.nanorethHash,
      evmOfficialTxHash: a.systemTx.officialHash,
      evmHashSource: a.systemTx.source,
      evmBlockNumber: a.systemTx.blockNumber,
      evmBlockTime: ts !== null ? new Date(ts) : null,
      ambiguousMatch: a.ambiguousMatch,
    });
    assigned.add(a.hlTxHash);
  }

  let unresolved = terminal.size; // records already retired for corruption this cycle
  let stillPending = 0;
  for (const d of pendingDocs) {
    if (assigned.has(d.hlTxHash) || terminal.has(d.hlTxHash)) continue;
    // An immature window means the system tx may simply not exist yet — leave it pending
    // and don't spend budget; head advances and it matures within ~lookahead seconds.
    if (immature.has(d.hlTxHash)) {
      stillPending++;
      continue;
    }
    const attempts = await incrementResolveAttempt(d.hlTxHash);
    if (attempts >= deps.maxAttempts) {
      deps.logger?.warn('resolution: retiring record to unresolved (retry budget exhausted)', {
        hlTxHash: d.hlTxHash,
        attempts,
      });
      await markUnresolved(d.hlTxHash);
      unresolved++;
    } else {
      stillPending++;
    }
  }

  return { matched: assignments.length, unresolved, stillPending };
}
