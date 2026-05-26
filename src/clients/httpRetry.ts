/** An HTTP response with a non-2xx status. `retryable` is true for transient
 * statuses (5xx, 429) and false for deterministic client errors (4xx). */
export class HttpResponseError extends Error {
  readonly retryable: boolean;
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpResponseError';
    this.retryable = status >= 500 || status === 429;
  }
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
    try {
      return opts.timeoutMs ? await withTimeout(fn, opts.timeoutMs) : await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt === opts.retries) break;
      opts.onRetry?.(attempt + 1, err);
      const backoff = opts.baseMs * 2 ** attempt;
      const jitter = backoff * 0.5 * random(); // 0–50% extra
      await sleep(backoff + jitter);
    }
  }
  throw lastErr;
}
