// Typed access to the single-document `workerHealth` snapshot. Each loop
// writes only its own fields via $set (no $inc — runtime counters are
// in-process prom-client metrics, not stored here). The verifier counts are
// the exception: kept as in-process totals and mirrored here on each sample.

import { WorkerHealthModel } from "./models.js";

const PRIMARY = "primary";

type HashVerifyOutcome = "ok" | "mismatch" | "lag" | "rpc_error";

type HealthFields = Partial<{
  primaryHeartbeatAt: Date;
  chainHeadBlockNumber: number;
  chainHeadCheckedAt: Date;
  enrichmentHeartbeatAt: Date;
  tokenRefreshHeartbeatAt: Date;
  enrichmentQueueDepth: number;
  oldestQueuedAgeMs: number | null;
  primaryRpcOk: boolean;
  lastHashVerifyAttemptAt: Date;
  lastHashVerifyAt: Date;
  lastHashVerifyOutcome: HashVerifyOutcome | null;
  hashVerifyOkCount: number;
  hashVerifyMismatchCount: number;
  hashVerifyLagCount: number;
  hashVerifyRpcErrorCount: number;
  hashVerifyConsecutiveMismatches: number;
  hashVerifyActive: boolean;
  hashVerifyEscalated: boolean;
  firstMismatchAt: Date | null;
  lastMismatchAt: Date;
  lastMismatchBlock: number;
  lastMismatchReasons: string[];
  tokenMapRefreshedAt: Date;
}>;

async function bump(fields: HealthFields): Promise<void> {
  await WorkerHealthModel.updateOne({ name: PRIMARY }, { $set: fields }, { upsert: true });
}

export function bumpPrimary(fields: {
  heartbeatAt: Date;
  primaryRpcOk: boolean;
  chainHeadBlockNumber?: number;
  chainHeadCheckedAt?: Date;
}): Promise<void> {
  return bump({
    primaryHeartbeatAt: fields.heartbeatAt,
    primaryRpcOk: fields.primaryRpcOk,
    ...(fields.chainHeadBlockNumber !== undefined && {
      chainHeadBlockNumber: fields.chainHeadBlockNumber,
    }),
    ...(fields.chainHeadCheckedAt !== undefined && { chainHeadCheckedAt: fields.chainHeadCheckedAt }),
  });
}

export function bumpEnrichment(fields: {
  heartbeatAt: Date;
  enrichmentQueueDepth: number;
  oldestQueuedAgeMs: number | null;
}): Promise<void> {
  return bump({
    enrichmentHeartbeatAt: fields.heartbeatAt,
    enrichmentQueueDepth: fields.enrichmentQueueDepth,
    oldestQueuedAgeMs: fields.oldestQueuedAgeMs,
  });
}

/**
 * Mirror one verifier sample's in-process state to the snapshot. `lastVerifyAt`
 * is omitted on lag/rpc_error (no completed comparison); the `lastMismatch*`
 * fields are written only on a mismatch so reconcile (`ok`) preserves the
 * historical record. `firstMismatchAt` is written even when null so a reconcile
 * clears the active episode.
 */
export function bumpHashVerify(fields: {
  lastAttemptAt: Date;
  lastVerifyAt?: Date;
  lastOutcome: HashVerifyOutcome;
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
}): Promise<void> {
  return bump({
    lastHashVerifyAttemptAt: fields.lastAttemptAt,
    ...(fields.lastVerifyAt !== undefined && { lastHashVerifyAt: fields.lastVerifyAt }),
    lastHashVerifyOutcome: fields.lastOutcome,
    hashVerifyOkCount: fields.okCount,
    hashVerifyMismatchCount: fields.mismatchCount,
    hashVerifyLagCount: fields.lagCount,
    hashVerifyRpcErrorCount: fields.rpcErrorCount,
    hashVerifyConsecutiveMismatches: fields.consecutiveMismatches,
    hashVerifyActive: fields.active,
    hashVerifyEscalated: fields.escalated,
    firstMismatchAt: fields.firstMismatchAt,
    ...(fields.lastMismatchAt !== undefined && { lastMismatchAt: fields.lastMismatchAt }),
    ...(fields.lastMismatchBlock !== undefined && { lastMismatchBlock: fields.lastMismatchBlock }),
    ...(fields.lastMismatchReasons !== undefined && { lastMismatchReasons: fields.lastMismatchReasons }),
  });
}

/**
 * One-time boot clear: zero the process-lifetime hash-verify counts and unset
 * the last-sample stamps so `/healthz` doesn't read stale-high before this
 * process's first sample. Keeps the `lastMismatch*` forensic record (the one
 * hash-verify signal with a durable, cross-restart read pattern).
 */
export async function resetHashVerifyEpisode(): Promise<void> {
  await WorkerHealthModel.updateOne(
    { name: PRIMARY },
    {
      $set: {
        hashVerifyOkCount: 0,
        hashVerifyMismatchCount: 0,
        hashVerifyLagCount: 0,
        hashVerifyRpcErrorCount: 0,
        hashVerifyConsecutiveMismatches: 0,
        hashVerifyActive: false,
        hashVerifyEscalated: false,
        firstMismatchAt: null,
        lastHashVerifyOutcome: null,
      },
      $unset: { lastHashVerifyAttemptAt: "", lastHashVerifyAt: "" },
    },
    { upsert: true },
  );
}

export function bumpTokenRefresh(fields: {
  heartbeatAt: Date;
  tokenMapRefreshedAt?: Date;
}): Promise<void> {
  return bump({
    tokenRefreshHeartbeatAt: fields.heartbeatAt,
    ...(fields.tokenMapRefreshedAt !== undefined && {
      tokenMapRefreshedAt: fields.tokenMapRefreshedAt,
    }),
  });
}

export interface WorkerHealthSnapshot {
  primaryHeartbeatAt?: Date;
  chainHeadBlockNumber?: number;
  chainHeadCheckedAt?: Date;
  enrichmentHeartbeatAt?: Date;
  tokenRefreshHeartbeatAt?: Date;
  enrichmentQueueDepth?: number;
  oldestQueuedAgeMs?: number | null;
  primaryRpcOk?: boolean;
  // Process-lifetime group: counts + last-sample stamps + outcome. Reset on
  // restart (boot zeroes/unsets them); an `ok` does NOT reset them (survives
  // reconcile). lastHashVerifyOutcome reflects the most recent sample.
  lastHashVerifyAttemptAt?: Date;
  lastHashVerifyAt?: Date;
  lastHashVerifyOutcome?: HashVerifyOutcome | null;
  hashVerifyOkCount?: number;
  hashVerifyMismatchCount?: number;
  hashVerifyLagCount?: number;
  hashVerifyRpcErrorCount?: number;
  // Durable forensic record — the only hash-verify fields that survive restart:
  lastMismatchAt?: Date;
  lastMismatchBlock?: number;
  lastMismatchReasons?: string[];
  // Active-episode group (cleared on reconcile + at boot):
  hashVerifyActive?: boolean;
  hashVerifyEscalated?: boolean;
  hashVerifyConsecutiveMismatches?: number;
  firstMismatchAt?: Date | null;
  tokenMapRefreshedAt?: Date;
}

/** Read the snapshot for `/healthz` and `/metrics`. Null before the worker first writes. */
export async function readWorkerHealth(): Promise<WorkerHealthSnapshot | null> {
  return WorkerHealthModel.findOne({ name: PRIMARY }, { _id: 0, __v: 0, name: 0 })
    .lean()
    .exec() as Promise<WorkerHealthSnapshot | null>;
}
