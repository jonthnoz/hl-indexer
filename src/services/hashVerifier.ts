// Hash-verification spot-check: the optional, observability-only oracle that
// confirms detected blocks against the canonical official RPC. It has NO loop
// of its own — the primary loop's next near-head live detection is the only
// trigger (`maybeSample`). A sample compares the archive-detected system txs
// against the official set (cardinality + payload fields + recomputed
// official-convention hash + archive sentinel) and surfaces ok/mismatch/lag/
// rpc_error. Every mismatch is surfaced immediately; persistence (wall-clock)
// only tightens the throttle floor and raises a louder PERSISTING signal.
// Never feeds the index, never gates ingestion, never affects /healthz.

import {
  CHAIN_ID,
  HASH_VERIFY_ACTIVE_INTERVAL_MS,
  HASH_VERIFY_ESCALATE_AFTER_MS,
  HASH_VERIFY_LIVE_LAG_BLOCKS,
  HASH_VERIFY_SAMPLE_INTERVAL_MS,
  OFFICIAL_HEAD_TTL_MS,
} from "../config/constants.js";
import { archiveSentinelOk, recomputeOfficialHash } from "../domain/classifier.js";
import type { RawEvmTx } from "../domain/types.js";
import { logger, type Logger } from "../logger.js";

type Outcome = "ok" | "mismatch" | "lag" | "rpc_error";

const PAYLOAD_FIELDS = ["from", "to", "value", "input", "nonce", "gas", "gasPrice"] as const;

function norm(v: string | null): string {
  return v === null ? "" : v.toLowerCase();
}

export interface HashVerifyBump {
  lastAttemptAt: Date;
  lastVerifyAt?: Date;
  lastOutcome: Outcome;
  okCount: number;
  mismatchCount: number;
  lagCount: number;
  rpcErrorCount: number;
  consecutiveMismatches: number;
  active: boolean;
  escalated: boolean;
  firstMismatchAt: Date | null;
  lastMismatchAt?: Date;
  lastMismatchBlock?: number;
  lastMismatchReasons?: string[];
}

export interface HashVerifierDeps {
  official: {
    getBlockNumber(): Promise<number>;
    getSystemTxsByBlockNumber(block: number): Promise<RawEvmTx[]>;
  };
  bumpHashVerify: (fields: HashVerifyBump) => Promise<void>;
  metric: { inc(labels: { outcome: Outcome }): void };
  chainId?: number;
  log?: Logger;
  now?: () => number;
}

export class HashVerifier {
  private readonly chainId: number;
  private readonly log: Logger;
  private readonly now: () => number;

  // Throttle / single-flight.
  private sampleNotBeforeAt = 0;
  private sampling = false;
  // Cached official head (lag check), TTL-gated.
  private officialHead = -1;
  private officialHeadAt = 0;
  // Active-episode state (cleared on reconcile).
  private active = false;
  private escalated = false;
  private firstMismatchAt: number | null = null;
  private consecutiveMismatches = 0;
  // Cumulative / historical state.
  private okCount = 0;
  private mismatchCount = 0;
  private lagCount = 0;
  private rpcErrorCount = 0;
  private lastMismatchAt: number | null = null;
  private lastMismatchBlock: number | null = null;
  private lastMismatchReasons: string[] = [];

  constructor(private readonly deps: HashVerifierDeps) {
    this.chainId = deps.chainId ?? CHAIN_ID;
    this.log = deps.log ?? logger;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Trigger from the primary loop, fire-and-forget. No-op (never throws) for
   * backfill (`lag` beyond the live window), while throttled, or while a
   * sample is in flight.
   */
  maybeSample(block: number, txs: RawEvmTx[], lag: number): void {
    if (txs.length === 0) return;
    if (lag > HASH_VERIFY_LIVE_LAG_BLOCKS) return; // backfill — don't verify
    if (this.now() < this.sampleNotBeforeAt) return; // throttle floor
    if (this.sampling) return; // single-flight
    this.sampling = true;
    void this.runSample(block, txs)
      .catch((err: unknown) => {
        // runSample handles its own outcomes; this guards an unexpected throw
        // (e.g. the workerHealth write failing) so it never escapes.
        this.log.error("hash-verify sample crashed", { block, err: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        this.sampling = false;
      });
  }

  private async runSample(block: number, txs: RawEvmTx[]): Promise<void> {
    let head: number;
    try {
      head = await this.officialHeadCached();
    } catch (err) {
      return this.recordRpcError(err);
    }
    if (head < block) return this.recordLag();

    let official: RawEvmTx[];
    let reasons: string[];
    try {
      official = await this.deps.official.getSystemTxsByBlockNumber(block);
      // compare()/recomputeOfficialHash() can throw on a malformed payload
      // (missing hash, bad address/index). That's "couldn't verify", not a
      // disagreement — keep it inside the try and classify as rpc_error so a
      // bad response can't silently escape the outcome path or, worse, trip the
      // mismatch escalation.
      reasons = this.compare(txs, official);
    } catch (err) {
      return this.recordRpcError(err);
    }

    if (reasons.length === 0) return this.recordOk(block);
    return this.recordMismatch(block, txs.length, official.length, reasons);
  }

  private async officialHeadCached(): Promise<number> {
    const now = this.now();
    if (this.officialHead >= 0 && now - this.officialHeadAt < OFFICIAL_HEAD_TTL_MS) {
      return this.officialHead;
    }
    const head = await this.deps.official.getBlockNumber();
    this.officialHead = head;
    this.officialHeadAt = now;
    return head;
  }

  /** Names each failed sub-check; empty array means a clean match. */
  private compare(archive: RawEvmTx[], official: RawEvmTx[]): string[] {
    const reasons: string[] = [];
    if (archive.length !== official.length) {
      reasons.push(`cardinality ${archive.length} vs ${official.length}`);
    }
    const officialByIdx = new Map(official.map((t) => [Number(BigInt(t.transactionIndex)), t]));
    for (const at of archive) {
      const idx = Number(BigInt(at.transactionIndex));
      if (!archiveSentinelOk(at)) reasons.push(`sentinel:idx${idx}`);
      const ot = officialByIdx.get(idx);
      if (ot === undefined) {
        reasons.push(`missing:idx${idx}`);
        continue;
      }
      for (const f of PAYLOAD_FIELDS) {
        if (norm(at[f]) !== norm(ot[f])) reasons.push(`field:${f}@idx${idx}`);
      }
      if (recomputeOfficialHash(at, this.chainId) !== ot.hash.toLowerCase()) {
        reasons.push(`hash:idx${idx}`);
      }
    }
    return reasons;
  }

  private async recordOk(block: number): Promise<void> {
    const wasActive = this.active;
    this.okCount += 1;
    this.active = false;
    this.escalated = false;
    this.firstMismatchAt = null;
    this.consecutiveMismatches = 0;
    this.sampleNotBeforeAt = this.now() + HASH_VERIFY_SAMPLE_INTERVAL_MS;
    this.deps.metric.inc({ outcome: "ok" });
    if (wasActive) this.log.info("hash-verify reconciled", { block });
    await this.flush("ok");
  }

  private async recordMismatch(block: number, archiveCount: number, officialCount: number, reasons: string[]): Promise<void> {
    const now = this.now();
    this.mismatchCount += 1;
    this.consecutiveMismatches += 1;
    this.lastMismatchAt = now;
    this.lastMismatchBlock = block;
    this.lastMismatchReasons = reasons;
    if (!this.active) {
      this.active = true;
      this.firstMismatchAt = now;
    }
    const mismatchActiveMs = this.firstMismatchAt === null ? 0 : now - this.firstMismatchAt;
    if (mismatchActiveMs >= HASH_VERIFY_ESCALATE_AFTER_MS) this.escalated = true;
    this.sampleNotBeforeAt = now + HASH_VERIFY_ACTIVE_INTERVAL_MS;
    this.deps.metric.inc({ outcome: "mismatch" });
    this.log.error(this.escalated ? "hash-verify mismatch PERSISTING" : "hash-verify mismatch", {
      block,
      archiveCount,
      officialCount,
      reasons,
      consecutiveMismatches: this.consecutiveMismatches,
      mismatchActiveMs,
    });
    await this.flush("mismatch");
  }

  /** Official lagging the block — couldn't verify yet. Episode + throttle untouched. */
  private async recordLag(): Promise<void> {
    this.lagCount += 1;
    this.deps.metric.inc({ outcome: "lag" });
    await this.flush("lag");
  }

  /** Official call failed — couldn't verify. Episode + throttle untouched. */
  private async recordRpcError(err: unknown): Promise<void> {
    this.rpcErrorCount += 1;
    this.deps.metric.inc({ outcome: "rpc_error" });
    this.log.warn("hash-verify rpc error", { err: err instanceof Error ? err.message : String(err) });
    await this.flush("rpc_error");
  }

  private async flush(outcome: Outcome): Promise<void> {
    const now = this.now();
    const completed = outcome === "ok" || outcome === "mismatch";
    await this.deps.bumpHashVerify({
      lastAttemptAt: new Date(now),
      ...(completed && { lastVerifyAt: new Date(now) }),
      lastOutcome: outcome,
      okCount: this.okCount,
      mismatchCount: this.mismatchCount,
      lagCount: this.lagCount,
      rpcErrorCount: this.rpcErrorCount,
      consecutiveMismatches: this.consecutiveMismatches,
      active: this.active,
      escalated: this.escalated,
      firstMismatchAt: this.firstMismatchAt === null ? null : new Date(this.firstMismatchAt),
      ...(outcome === "mismatch" && {
        lastMismatchAt: new Date(this.lastMismatchAt as number),
        lastMismatchBlock: this.lastMismatchBlock as number,
        lastMismatchReasons: this.lastMismatchReasons,
      }),
    });
  }
}
