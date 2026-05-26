/** Acquire permits before an outbound request, waiting when the bucket is short. */
export interface RateLimiter {
  /** Reserve `cost` permits (default 1), resolving once they're available. */
  acquire(cost?: number): Promise<void>;
}

export interface RateLimiterOptions {
  /** Sustained budget per minute. `<= 0` disables limiting (acquire is a no-op). */
  permitsPerMin: number;
  /** Burst capacity (permits). Defaults to ~1s of budget: `max(1, ceil(permitsPerMin / 60))`. */
  capacity?: number;
  /** Injectable clock (tests pin it); defaults to `Date.now`. */
  now?: () => number;
  /** Injectable sleeper (tests pass a no-op/spy); defaults to `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Token-bucket rate limiter. `acquire(cost)` refills lazily by elapsed time, then
 * spends `cost` permits, sleeping for the shortfall when the bucket is short.
 *
 * The refill ceiling flexes up to `max(capacity, cost)` so a call costing more than
 * `capacity` waits only for its missing permits instead of deadlocking. Acquires are
 * serialized through a promise chain, so concurrent callers queue rather than race the
 * token count. The rolling-minute total stays ≈ `permitsPerMin + max(capacity, cost)`,
 * so keep `permitsPerMin` below the real limit for headroom.
 */
export function createRateLimiter(opts: RateLimiterOptions): RateLimiter {
  if (opts.permitsPerMin <= 0) return { acquire: async () => {} };

  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const refillPerMs = opts.permitsPerMin / 60_000;
  const capacity = opts.capacity ?? Math.max(1, Math.ceil(opts.permitsPerMin / 60));

  let tokens = capacity;
  let last = now();
  let tail: Promise<void> = Promise.resolve();

  const refill = (ceiling: number): void => {
    const t = now();
    tokens = Math.min(ceiling, tokens + (t - last) * refillPerMs);
    last = t;
  };

  async function take(cost: number): Promise<void> {
    const ceiling = Math.max(capacity, cost);
    refill(ceiling);
    if (tokens >= cost) {
      tokens -= cost;
      return;
    }
    await sleep((cost - tokens) / refillPerMs);
    refill(ceiling);
    tokens -= cost; // may dip slightly negative on timer skew; the next refill recovers it
  }

  return {
    acquire(cost = 1) {
      if (!Number.isFinite(cost) || cost < 0) {
        throw new RangeError(`rate limiter: cost must be a finite number >= 0, got ${cost}`);
      }
      if (cost === 0) return Promise.resolve();
      // Serialize so concurrent acquires queue instead of racing the token count.
      const run = tail.then(() => take(cost));
      tail = run.catch(() => {});
      return run;
    },
  };
}
