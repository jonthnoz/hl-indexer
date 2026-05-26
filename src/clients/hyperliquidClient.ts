import { HttpResponseError, withRetry, type RetryOptions } from './httpRetry.js';
import type { LedgerRow, SpotToken } from '../domain/types.js';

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
}

const DEFAULT_RETRY: RetryOptions = { retries: 5, baseMs: 250 };

/** Create a thin, retrying client over the Hyperliquid `POST /info` endpoint. */
export function createHyperliquidClient(opts: HyperliquidClientOptions): HyperliquidClient {
  const fetchFn = opts.fetchFn ?? fetch;
  const retry = opts.retry ?? DEFAULT_RETRY;

  async function post<T>(body: Record<string, unknown>): Promise<T> {
    return withRetry(async (signal) => {
      const res = await fetchFn(opts.infoUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        throw new HttpResponseError(res.status, `Hyperliquid info request failed: ${res.status}`);
      }
      return (await res.json()) as T;
    }, retry);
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
