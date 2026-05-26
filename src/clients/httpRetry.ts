/** An HTTP response with a non-2xx status. `retryable` is true for transient
 * statuses (5xx, 429) and false for deterministic client errors (4xx).
 * `retryAfterMs` carries a parsed `Retry-After` hint when the server sent one. */
export class HttpResponseError extends Error {
  readonly retryable: boolean;
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'HttpResponseError';
    this.retryable = status >= 500 || status === 429;
  }
}

/**
 * Parse a `Retry-After` header (RFC 7231: delay-seconds or an HTTP-date) into ms,
 * or `undefined` when absent/unparseable. Negative/past values clamp to 0.
 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value == null) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.max(0, dateMs - Date.now());
}

export interface RetryOptions {
  /** Maximum additional attempts after the first (total tries = retries + 1). */
  retries: number;
  /** Base backoff in ms; attempt N waits ~baseMs * 2^N (plus jitter). */
  baseMs: number;
  /** Optional per-attempt timeout. */
  timeoutMs?: number;
  /** Injectable sleeper (tests pass a no-op); defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable randomness for jitter (tests pin to 0); defaults to Math.random. */
  random?: () => number;
  /** Called before each retry with the upcoming attempt number and the error. */
  onRetry?: (attempt: number, err: unknown) => void;
  /** Classifies whether an error is worth retrying; defaults to `defaultIsRetryable`. */
  isRetryable?: (err: unknown) => boolean;
  /** Runs before every attempt (incl. retries), outside the timeout — e.g. a rate-limit
   * gate. Its wait is intentionally not counted against `timeoutMs`. */
  beforeAttempt?: () => Promise<void>;
}

/**
 * Default retry classification: an error opts out by exposing `retryable: false`
 * (e.g. `RpcError` for deterministic JSON-RPC codes, `HttpResponseError` for 4xx).
 * Everything else — network errors, timeouts, unknown — is retryable.
 */
export function defaultIsRetryable(err: unknown): boolean {
  return (err as { retryable?: boolean } | null)?.retryable ?? true;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Run `fn` with a per-attempt timeout, aborting via an `AbortController`.
 * NOTE: the abort only cancels work in functions that **forward the signal**
 * (the fetch clients pass it to `fetch`). A generic caller that ignores the
 * signal still gets the timeout rejection, but its promise is not truly
 * cancelled — `withRetry` cannot cancel arbitrary promises.
 */
async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timeout after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

/**
 * Run `fn` with bounded retries, exponential backoff and jitter, and an optional
 * per-attempt timeout. Stops immediately on a non-retryable error (see
 * `isRetryable`), otherwise rethrows the last error once retries are exhausted.
 * `fn` receives an `AbortSignal` (only meaningful when `timeoutMs` is set and
 * `fn` forwards it). Sleep/randomness are injectable for deterministic tests.
 */
export async function withRetry<T>(
  fn: (signal?: AbortSignal) => Promise<T>,
  opts: RetryOptions,
): Promise<T> {
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  const isRetryable = opts.isRetryable ?? defaultIsRetryable;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    // Gate (e.g. rate limiter) runs outside the try/timeout: its wait must neither be
    // mis-retried as a request failure nor count against the per-attempt timeout.
    await opts.beforeAttempt?.();
    try {
      return opts.timeoutMs ? await withTimeout(fn, opts.timeoutMs) : await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt === opts.retries) break;
      opts.onRetry?.(attempt + 1, err);
      const backoff = opts.baseMs * 2 ** attempt;
      const jitter = backoff * 0.5 * random(); // 0–50% extra
      const retryAfterMs = (err as { retryAfterMs?: number } | null)?.retryAfterMs ?? 0;
      await sleep(Math.max(backoff + jitter, retryAfterMs));
    }
  }
  throw lastErr;
}
