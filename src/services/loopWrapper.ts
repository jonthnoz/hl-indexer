// Generic loop runner shared by the worker's loops. A tick that throws never
// kills the loop: the error is logged, the loop-specific health flush runs,
// and the loop backs off — until `retryAt` for a RateLimitedError, else
// exponential-with-jitter capped. On success the backoff resets and the loop
// waits its normal interval.

import { BACKOFF_BASE_MS, BACKOFF_MAX_MS } from "../config/constants.js";
import { RateLimitedError } from "../domain/types.js";
import { logger, type Logger } from "../logger.js";

export interface LoopOptions {
  name: string;
  tick: () => Promise<void>;
  intervalMs: number;
  signal: AbortSignal;
  /** Loop-specific health flush on a caught error (e.g. primaryRpcOk=false + heartbeat). */
  onCaughtError?: (err: unknown) => Promise<void>;
  log?: Logger;
  /** Injectable for tests; defaults to an abort-aware timer. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

/** Resolve after `ms`, or immediately when `signal` aborts (whichever first). */
export function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Backoff (or Retry-After) wait in ms for a caught error. */
export function waitForError(err: unknown, backoffMs: number, nowMs: number): number {
  if (err instanceof RateLimitedError && err.retryAt !== null) {
    return Math.max(0, err.retryAt.getTime() - nowMs);
  }
  const jitter = Math.random() * backoffMs * 0.5;
  return Math.min(backoffMs + jitter, BACKOFF_MAX_MS);
}

export async function runLoop(opts: LoopOptions): Promise<void> {
  const log = opts.log ?? logger;
  const sleep = opts.sleep ?? interruptibleSleep;
  const now = opts.now ?? Date.now;
  let backoff = BACKOFF_BASE_MS;

  while (!opts.signal.aborted) {
    let waitMs = opts.intervalMs;
    try {
      await opts.tick();
      backoff = BACKOFF_BASE_MS;
    } catch (err) {
      log.error(`${opts.name} loop iteration failed`, {
        err: err instanceof Error ? err.message : String(err),
      });
      if (opts.onCaughtError) {
        try {
          await opts.onCaughtError(err);
        } catch (flushErr) {
          log.error(`${opts.name} loop: health flush failed`, {
            err: flushErr instanceof Error ? flushErr.message : String(flushErr),
          });
        }
      }
      waitMs = waitForError(err, backoff, now());
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
    // Skip the wait entirely if shutdown arrived during the tick; otherwise
    // sleep interruptibly so an abort mid-wait wakes us immediately.
    if (opts.signal.aborted) break;
    await sleep(waitMs, opts.signal);
  }
}
