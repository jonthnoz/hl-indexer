// Process-wide token bucket. Shared across every loop that hits the archive
// RPC so a backfill burst can't starve other consumers. `now`/`sleep` are
// injectable for deterministic tests.

export interface TokenBucketDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const realDeps: TokenBucketDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private readonly capacity: number;

  /**
   * `ratePerSec` is the sustained refill rate; `capacity` is the burst
   * ceiling (defaults to the rate). Set `capacity` above the rate to admit
   * a single burst larger than one second's worth — e.g. a backfill batch —
   * while still pacing the average at the rate.
   */
  constructor(
    private readonly ratePerSec: number,
    private readonly deps: TokenBucketDeps = realDeps,
    capacity: number = ratePerSec,
  ) {
    if (ratePerSec <= 0) throw new Error(`ratePerSec must be positive: ${ratePerSec}`);
    if (capacity < ratePerSec) {
      throw new Error(`capacity (${capacity}) must be >= ratePerSec (${ratePerSec})`);
    }
    this.capacity = capacity;
    this.tokens = capacity;
    this.lastRefill = deps.now();
  }

  private refill(): void {
    const t = this.deps.now();
    const elapsed = (t - this.lastRefill) / 1000;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.ratePerSec);
      this.lastRefill = t;
    }
  }

  /** Acquire `n` tokens, waiting if the bucket is short. */
  async acquire(n = 1): Promise<void> {
    // Guard first: NaN slips past the capacity check below (NaN comparisons
    // are false) and would spin forever; a negative demand would *add* tokens.
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`token demand must be positive: ${n}`);
    }
    if (n > this.capacity) {
      // Unsatisfiable by refill alone — a caller/config bug (e.g. a batch
      // larger than the burst ceiling). Fail loudly rather than undercharge.
      throw new Error(`acquire(${n}) exceeds bucket capacity (${this.capacity})`);
    }
    for (;;) {
      this.refill();
      if (this.tokens >= n) {
        this.tokens -= n;
        return;
      }
      const deficit = n - this.tokens;
      await this.deps.sleep(Math.ceil((deficit / this.ratePerSec) * 1000));
    }
  }
}
