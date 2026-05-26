// Single serial consumer of the enrichment FIFO. Per event: fetch the HL
// ledger window, match position-aware against collision peers, and either
// finalise (matched), consume a retry slot (no-match / partial / transient),
// or — on HL 429 — pause via hlInfoNotBeforeAt without consuming a slot.

import type { Types } from "mongoose";

import {
  ENRICHMENT_TICK_MS,
  HL_INFO_RATE_LIMIT_DEFAULT_MS,
  HL_LOOKBACK_MS,
  MAX_ENRICH_ATTEMPTS,
  RATE_LIMIT_MAX_WAIT_MS,
  SHUTDOWN_DRAIN_MS,
} from "../config/constants.js";
import type { TokenLookup } from "../domain/classifier.js";
import { findMatch, type MatchEvent, type PeerRow } from "../domain/enrichmentMatch.js";
import { RateLimitedError, type HlLedgerRecord } from "../domain/types.js";
import { logger, type Logger } from "../logger.js";
import type { EnrichmentTarget } from "../repositories/transfers.js";
import { interruptibleSleep } from "./loopWrapper.js";
import type { EnrichmentQueue } from "./enrichmentQueue.js";
import type { EnrichmentState } from "./enrichmentState.js";

export interface EnrichmentDeps {
  queue: EnrichmentQueue;
  state: EnrichmentState;
  tokens: TokenLookup;
  hlInfo: {
    userNonFundingLedgerUpdates(q: { user: string; startTime: number; endTime: number }): Promise<HlLedgerRecord[]>;
  };
  getEnrichmentTarget: (id: Types.ObjectId) => Promise<EnrichmentTarget | null>;
  findCollisionPeers: (q: {
    receiverWallet: string;
    tokenSystemAddress: string;
    amountWei: bigint;
    startTime: Date;
    endTime: Date;
  }) => Promise<PeerRow[]>;
  findClaimedHashes: (hashes: readonly string[]) => Promise<Set<string>>;
  updateStatusMatched: (id: Types.ObjectId, m: { hlTxHash: string; hlTimestamp: Date; senderWallet: string }) => Promise<void>;
  incEnrichAttempts: (id: Types.ObjectId, lastEnrichError: string) => Promise<void>;
  setEnrichFailed: (id: Types.ObjectId, lastEnrichError: string) => Promise<void>;
  bumpEnrichment: (f: { heartbeatAt: Date; enrichmentQueueDepth: number; oldestQueuedAgeMs: number | null }) => Promise<void>;
  log?: Logger;
  now?: () => number;
}

function isHlTxHashConflict(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: number }).code === 11000 &&
    (err as { keyPattern?: Record<string, unknown> }).keyPattern?.hlTxHash !== undefined
  );
}

async function bumpHeartbeat(deps: EnrichmentDeps): Promise<void> {
  const oldest = deps.queue.getOldestEnqueuedAt();
  // Queue age intentionally uses wall-clock, not deps.now: the queue stamps
  // enqueuedAt with wall-clock, and the enrichment_queue_oldest_age_seconds
  // gauge does the same — keeping both views consistent. (deps.now drives the
  // loop's rate-limit/drain timing only.)
  await deps.bumpEnrichment({
    heartbeatAt: new Date(),
    enrichmentQueueDepth: deps.queue.getDepth(),
    oldestQueuedAgeMs: oldest === null ? null : Date.now() - oldest.getTime(),
  });
}

async function recordFailure(deps: EnrichmentDeps, row: EnrichmentTarget, message: string): Promise<void> {
  if (row.enrichAttempts + 1 >= MAX_ENRICH_ATTEMPTS) {
    await deps.setEnrichFailed(row._id, message);
  } else {
    await deps.incEnrichAttempts(row._id, message);
  }
}

export async function processEvent(deps: EnrichmentDeps, id: Types.ObjectId): Promise<void> {
  const log = deps.log ?? logger;
  const now = deps.now ?? Date.now;
  try {
    const row = await deps.getEnrichmentTarget(id);
    if (row === null || row.status !== "pending_hl") return; // revived / already handled
    if (row.receiverWallet === undefined || row.amountWei === undefined || row.tokenName === undefined) {
      // A pending_hl row always carries the decoded fields (set by the
      // classifier / promotion). Missing them is corruption that retry can't
      // heal — go terminal immediately.
      log.warn("pending_hl invariant violated: missing decoded fields", { id: String(id) });
      await deps.setEnrichFailed(row._id, "pending_hl invariant violated: missing decoded fields");
      return;
    }
    const meta = deps.tokens.get(row.tokenSystemAddress);
    if (meta === undefined) {
      await recordFailure(deps, row, "token not in map at enrichment time");
      return;
    }

    const endTime = row.evmTimestamp.getTime();
    const startTime = endTime - HL_LOOKBACK_MS;

    let candidates: HlLedgerRecord[];
    try {
      candidates = await deps.hlInfo.userNonFundingLedgerUpdates({ user: row.receiverWallet, startTime, endTime });
    } catch (err) {
      if (err instanceof RateLimitedError) {
        // 429 carve-out: pause, do NOT consume a slot, leave row pending_hl.
        const until = err.retryAt !== null ? err.retryAt.getTime() : now() + HL_INFO_RATE_LIMIT_DEFAULT_MS;
        deps.state.hlInfoNotBeforeAt = Math.min(until, now() + RATE_LIMIT_MAX_WAIT_MS);
        return;
      }
      await recordFailure(deps, row, err instanceof Error ? err.message : String(err));
      return;
    }

    const amountWei = BigInt(row.amountWei);
    const event: MatchEvent = {
      evmBlockNumber: row.evmBlockNumber,
      evmTransactionIndex: row.evmTransactionIndex,
      receiverWallet: row.receiverWallet,
      tokenSystemAddress: row.tokenSystemAddress,
      tokenName: row.tokenName,
      amountWei,
    };
    const peers = await deps.findCollisionPeers({
      receiverWallet: row.receiverWallet,
      tokenSystemAddress: row.tokenSystemAddress,
      amountWei,
      startTime: new Date(startTime),
      endTime: new Date(endTime),
    });
    const claimedHashes = await deps.findClaimedHashes(candidates.map((c) => c.hash));
    const outcome = findMatch({ event, peers, candidates, claimedHashes, evmDecimals: meta.evmDecimals });

    if (outcome.kind === "matched") {
      try {
        await deps.updateStatusMatched(id, {
          hlTxHash: outcome.hlRecord.hash,
          hlTimestamp: new Date(outcome.hlRecord.time),
          senderWallet: outcome.senderWallet,
        });
        if (outcome.senderWallet !== row.receiverWallet) {
          log.warn("hl/evm wallet divergence — protocol shape change?", {
            evmTxHash: row.evmTxHash,
            senderWallet: outcome.senderWallet,
            receiverWallet: row.receiverWallet,
          });
        }
      } catch (err) {
        if (isHlTxHashConflict(err)) {
          // Another row claimed this candidate. Leave pending_hl with no slot
          // consumed; the sweeper re-enqueues for a fresh pass and claimedHashes
          // will exclude it next time (converges as claims accumulate).
          log.warn("hlTxHash claim conflict; deferring for a fresh pass", { id: String(id) });
          return;
        }
        throw err;
      }
    } else if (outcome.kind === "partial_hl") {
      await recordFailure(deps, row, `no match (${outcome.reason})`);
    } else {
      log.warn("enrichment unexpected_peer_state", { id: String(id), reason: outcome.reason });
      await recordFailure(deps, row, `unexpected_peer_state: ${outcome.reason}`);
    }
  } finally {
    deps.queue.release(id);
    await bumpHeartbeat(deps);
  }
}

export async function runEnrichmentLoop(deps: EnrichmentDeps, signal: AbortSignal): Promise<void> {
  const log = deps.log ?? logger;
  const now = deps.now ?? Date.now;
  await bumpHeartbeat(deps); // bootstrap so the heartbeat is never undefined post-init

  while (!signal.aborted) {
    try {
      if (now() < deps.state.hlInfoNotBeforeAt) {
        await bumpHeartbeat(deps);
        await interruptibleSleep(ENRICHMENT_TICK_MS, signal);
        continue;
      }
      const id = deps.queue.dequeue();
      if (id === null) {
        await bumpHeartbeat(deps);
        await interruptibleSleep(ENRICHMENT_TICK_MS, signal);
        continue;
      }
      await processEvent(deps, id);
    } catch (err) {
      log.error("enrichment loop iteration failed", { err: err instanceof Error ? err.message : String(err) });
      await interruptibleSleep(ENRICHMENT_TICK_MS, signal);
    }
  }

  // Shutdown drain: finish what's queued under the deadline (ignoring the abort).
  const deadline = now() + SHUTDOWN_DRAIN_MS;
  while (now() < deadline && now() >= deps.state.hlInfoNotBeforeAt) {
    const id = deps.queue.dequeue();
    if (id === null) break;
    try {
      await processEvent(deps, id);
    } catch (err) {
      log.error("enrichment drain: processEvent failed", { err: err instanceof Error ? err.message : String(err) });
    }
  }
}
