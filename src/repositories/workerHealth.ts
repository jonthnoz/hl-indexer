// Typed access to the single-document `workerHealth` snapshot. Each loop
// writes only its own fields via $set (no $inc — runtime counters are
// in-process prom-client metrics, not stored here).

import { WorkerHealthModel } from "./models.js";

const PRIMARY = "primary";

type HealthFields = Partial<{
  primaryHeartbeatAt: Date;
  chainHeadBlockNumber: number;
  chainHeadCheckedAt: Date;
  enrichmentHeartbeatAt: Date;
  canaryHeartbeatAt: Date;
  tokenRefreshHeartbeatAt: Date;
  enrichmentQueueDepth: number;
  oldestQueuedAgeMs: number | null;
  archiveOk: boolean;
  officialOk: boolean;
  lastCanaryStatus: "ok" | "drift" | "unavailable" | "stale" | null;
  canaryOkCount: number;
  canaryDriftCount: number;
  canaryUnavailableCount: number;
  tokenMapRefreshedAt: Date;
  paused: boolean;
}>;

async function bump(fields: HealthFields): Promise<void> {
  await WorkerHealthModel.updateOne({ name: PRIMARY }, { $set: fields }, { upsert: true });
}

export function bumpPrimary(fields: {
  heartbeatAt: Date;
  archiveOk: boolean;
  chainHeadBlockNumber?: number;
  chainHeadCheckedAt?: Date;
}): Promise<void> {
  return bump({
    primaryHeartbeatAt: fields.heartbeatAt,
    archiveOk: fields.archiveOk,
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

export function bumpCanary(fields: {
  heartbeatAt: Date;
  officialOk: boolean;
  lastCanaryStatus: "ok" | "drift" | "unavailable" | null;
  canaryOkCount: number;
  canaryDriftCount: number;
  canaryUnavailableCount: number;
  paused: boolean;
}): Promise<void> {
  return bump({
    canaryHeartbeatAt: fields.heartbeatAt,
    officialOk: fields.officialOk,
    lastCanaryStatus: fields.lastCanaryStatus,
    canaryOkCount: fields.canaryOkCount,
    canaryDriftCount: fields.canaryDriftCount,
    canaryUnavailableCount: fields.canaryUnavailableCount,
    paused: fields.paused,
  });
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
  canaryHeartbeatAt?: Date;
  tokenRefreshHeartbeatAt?: Date;
  enrichmentQueueDepth?: number;
  oldestQueuedAgeMs?: number | null;
  archiveOk?: boolean;
  officialOk?: boolean;
  lastCanaryStatus?: "ok" | "drift" | "unavailable" | "stale" | null;
  canaryOkCount?: number;
  canaryDriftCount?: number;
  canaryUnavailableCount?: number;
  tokenMapRefreshedAt?: Date;
  paused?: boolean;
}

/** Read the snapshot for `/healthz` and `/metrics`. Null before the worker first writes. */
export async function readWorkerHealth(): Promise<WorkerHealthSnapshot | null> {
  return WorkerHealthModel.findOne({ name: PRIMARY }, { _id: 0, __v: 0, name: 0 })
    .lean()
    .exec() as Promise<WorkerHealthSnapshot | null>;
}
