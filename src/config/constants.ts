// Internal tuning constants. Adjustable in code, not at runtime — none of
// these is worth a runtime knob for this workload. Promoting any to env is
// a one-line change if a deployment needs it.

// Primary loop. Poll at ~the block time so each tick keeps pace with head
// (gentle enough to not busy-poll when caught up).
export const POLL_INTERVAL_MS = 1_000;
// First-run anchor when no cursor exists and START_BLOCK is unset: head − this.
export const DEFAULT_BACKFILL_BLOCKS = 50_000;
// Min gap between primary-loop-forced spotMeta refreshes (on structural-unknown
// system addresses), so a backfill through since-unlinked tokens can't storm.
export const FORCED_REFRESH_COOLDOWN_MS = 30_000;

// Max blocks fetched per tick. The loop always processes whatever accumulated
// since the last tick (1–2 near the tip, up to this when catching up), so it
// tracks head within a couple of blocks instead of flooring at a threshold.
export const BACKFILL_BATCH_SIZE = 25;

// Enrichment
export const ENRICHMENT_TICK_MS = 1_000;
// Retry backoff between enrichment attempts (not the first attempt — that's
// immediate; see findSweepablePending). Spaces the MAX_ENRICH_ATTEMPTS retries
// so a row whose HL record lands late still gets attempts before giving up.
export const ENRICHMENT_RETRY_DELAY_MS = 60_000;
export const HL_LOOKBACK_MS = 120_000;
// Forward buffer on the lookup window: evmTimestamp is whole-second (truncated),
// but the HL Core `time` is true ms and can land just after it — without this,
// the backward-only window misses those records.
export const HL_LOOKAHEAD_MS = 5_000;
export const MAX_ENRICH_ATTEMPTS = 5;
// The sweeper runs as the enqueue phase of the enrichment loop (one loop owns
// the whole pending_hl→queue→enrich pipeline). Gate the scan to this interval
// so it doesn't run every fast drain tick.
export const SWEEP_INTERVAL_MS = 5_000;
// Cap pending rows enqueued per sweep so a large backfill / post-HL-pause
// backlog can't load an unbounded id list. Re-running each interval + FIFO
// dedup + (block,txIndex) ordering make a bounded batch a sliding window.
export const SWEEP_BATCH_SIZE = 1_000;
// Hard ceiling on resident enrichment-FIFO depth (enqueue skips when full;
// skipped rows stay pending_hl and are re-offered next sweep). Headroom above
// SWEEP_BATCH_SIZE so one full sweep never trips it.
export const ENRICHMENT_QUEUE_MAX_DEPTH = 2_000;

// Hash verification spot-check (official RPC as canonical oracle). No loop:
// the primary loop's next near-head live detection is the only trigger; the
// interval constants are throttle floors between samples, not timers.
export const HASH_VERIFY_SAMPLE_INTERVAL_MS = 600_000; // ~1 sample / 10 min when quiet
export const HASH_VERIFY_ACTIVE_INTERVAL_MS = 30_000; // floor while a mismatch is active
export const HASH_VERIFY_ESCALATE_AFTER_MS = 180_000; // unreconciled duration → louder PERSISTING signal
export const HASH_VERIFY_LIVE_LAG_BLOCKS = 60; // detections within ~1 min of head are "live"; beyond = backfill (skip)

// Token map
export const TOKEN_REFRESH_MS = 3_600_000;

// Rate limiting / RPC budget (archive). The bucket charges per JSON-RPC subrequest.
export const ARCHIVE_RPS_CEILING = 25;
// Official RPC is hard-capped at 100 req/min per IP; the verifier is its only
// consumer (≤2 calls/sample, infrequent), so 1 rps is generous insurance.
export const OFFICIAL_RPS_CEILING = 1;
// HL /info is weight-limited (~1200 weight/min/IP, ~20 weight per call ≈ 60
// req/min ≈ 1 rps). One shared bucket paces all HL callers (enrichment plus
// concurrent spotMeta refreshes); the reactive 429 pause is the Retry-After backstop.
export const HL_INFO_RPS_CEILING = 1;
// Cache the official head between verifier samples so back-to-back samples
// skip the lag head-check call.
export const OFFICIAL_HEAD_TTL_MS = 5_000;

// Per-call-type timeouts
export const ARCHIVE_RPC_TIMEOUT_MS = 10_000;
export const OFFICIAL_RPC_TIMEOUT_MS = 5_000;
export const HL_INFO_TIMEOUT_MS = 15_000;

// HL info 429 carve-out: default wait when Retry-After is absent, capped.
export const HL_INFO_RATE_LIMIT_DEFAULT_MS = 30_000;
export const RATE_LIMIT_MAX_WAIT_MS = 300_000;

// Backoff (transient errors / rate-limit without Retry-After)
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 300_000;

// Shutdown
export const SHUTDOWN_DRAIN_MS = 10_000;
export const SHUTDOWN_DEADLINE_MS = 15_000;

// HyperEVM chain id (used for the official-convention hash recompute).
export const CHAIN_ID = 999;
