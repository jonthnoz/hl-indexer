import { HttpResponseError, parseRetryAfter, withRetry, type RetryOptions } from './httpRetry.js';
import type { RateLimiter } from './rateLimiter.js';
import type { LedgerRow, SpotToken } from '../domain/types.js';

/** Rate-limit weight of a documented `/info` request (HL: 1200 weight/min per IP). */
export const INFO_WEIGHT = 20;

export interface HyperliquidClient {
  /** Non-funding ledger updates for a user from `startTime` (inclusive), capped at 2000 rows. */
  userNonFundingLedgerUpdates(
    user: string,
    startTime: number,
    endTime?: number,
  ): Promise<LedgerRow[]>;
  /** Spot metadata: token universe with EVM links and decimals. */
  spotMeta(): Promise<{ tokens: SpotToken[] }>;
}

export interface HyperliquidClientOptions {
  infoUrl: string;
  fetchFn?: typeof fetch;
  retry?: RetryOptions;
  /** Optional limiter; each request (incl. retries) acquires `INFO_WEIGHT` permits. */
  rateLimiter?: RateLimiter;
}

const DEFAULT_RETRY: RetryOptions = { retries: 5, baseMs: 250 };
const NO_LIMIT: RateLimiter = { acquire: async () => {} };

/** Create a thin, retrying client over the Hyperliquid `POST /info` endpoint. */
export function createHyperliquidClient(opts: HyperliquidClientOptions): HyperliquidClient {
  const fetchFn = opts.fetchFn ?? fetch;
  const retry = opts.retry ?? DEFAULT_RETRY;
  const limiter = opts.rateLimiter ?? NO_LIMIT;

  async function post<T>(body: Record<string, unknown>): Promise<T> {
    return withRetry(
      async (signal) => {
        const res = await fetchFn(opts.infoUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        });
        if (!res.ok) {
          throw new HttpResponseError(
            res.status,
            `Hyperliquid info request failed: ${res.status}`,
            parseRetryAfter(res.headers?.get('retry-after') ?? null),
          );
        }
        return (await res.json()) as T;
      },
      {
        ...retry,
        // Compose with any caller-provided hook; acquire last so a slow caller hook
        // doesn't hold a reserved permit (and a throwing one never consumes one).
        beforeAttempt: async () => {
          await retry.beforeAttempt?.();
          await limiter.acquire(INFO_WEIGHT);
        },
      },
    );
  }

  return {
    userNonFundingLedgerUpdates(user, startTime, endTime) {
      const body: Record<string, unknown> = {
        type: 'userNonFundingLedgerUpdates',
        user,
        startTime,
      };
      if (endTime !== undefined) body.endTime = endTime;
      return post<LedgerRow[]>(body);
    },
    spotMeta() {
      return post<{ tokens: SpotToken[] }>({ type: 'spotMeta' });
    },
  };
}
