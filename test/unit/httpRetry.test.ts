import { describe, expect, it, vi } from 'vitest';
import { parseRetryAfter, withRetry } from '../../src/clients/httpRetry.js';

const noSleep = () => Promise.resolve();

describe('withRetry', () => {
  it('returns immediately on success (one call)', async () => {
    const fn = vi.fn().mockResolvedValue('ok');
    await expect(withRetry(fn, { retries: 3, baseMs: 1, sleep: noSleep })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries then succeeds', async () => {
    let n = 0;
    const fn = vi.fn(async () => {
      if (++n < 3) throw new Error('boom');
      return 'done';
    });
    await expect(withRetry(fn, { retries: 5, baseMs: 1, sleep: noSleep })).resolves.toBe('done');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('throws the last error after exhausting retries (retries+1 calls)', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('always'));
    await expect(withRetry(fn, { retries: 2, baseMs: 1, sleep: noSleep })).rejects.toThrow(
      'always',
    );
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('uses exponential backoff (no jitter when random=0)', async () => {
    const delays: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      delays.push(ms);
    });
    const fn = vi.fn().mockRejectedValue(new Error('x'));
    await expect(
      withRetry(fn, { retries: 2, baseMs: 100, sleep, random: () => 0 }),
    ).rejects.toThrow();
    expect(delays).toEqual([100, 200]);
  });

  it('times out a hanging call', async () => {
    const hang = () => new Promise<string>(() => {});
    await expect(
      withRetry(hang, { retries: 0, baseMs: 1, timeoutMs: 20, sleep: noSleep }),
    ).rejects.toThrow(/timeout/i);
  });

  it('invokes onRetry for each retry attempt', async () => {
    const onRetry = vi.fn();
    const fn = vi.fn().mockRejectedValue(new Error('x'));
    await expect(
      withRetry(fn, { retries: 2, baseMs: 1, sleep: noSleep, onRetry }),
    ).rejects.toThrow();
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('does not retry an error marked retryable=false (fails fast)', async () => {
    const fn = vi.fn().mockRejectedValue(Object.assign(new Error('nope'), { retryable: false }));
    await expect(withRetry(fn, { retries: 5, baseMs: 1, sleep: noSleep })).rejects.toThrow('nope');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('runs beforeAttempt before every attempt (including retries)', async () => {
    const order: string[] = [];
    const beforeAttempt = vi.fn(async () => {
      order.push('gate');
    });
    let n = 0;
    const fn = vi.fn(async () => {
      order.push('fn');
      if (++n < 3) throw new Error('x');
      return 'ok';
    });
    await expect(
      withRetry(fn, { retries: 5, baseMs: 1, sleep: noSleep, beforeAttempt }),
    ).resolves.toBe('ok');
    expect(beforeAttempt).toHaveBeenCalledTimes(3);
    expect(order).toEqual(['gate', 'fn', 'gate', 'fn', 'gate', 'fn']);
  });

  it('does not count beforeAttempt wait against timeoutMs', async () => {
    // gate waits 30ms (real), the call is instant, timeout is 20ms → still succeeds,
    // because the gate runs outside the per-attempt timeout.
    const beforeAttempt = () => new Promise<void>((r) => setTimeout(r, 30));
    const fn = vi.fn().mockResolvedValue('ok');
    await expect(
      withRetry(fn, { retries: 0, baseMs: 1, timeoutMs: 20, sleep: noSleep, beforeAttempt }),
    ).resolves.toBe('ok');
  });

  it('honors Retry-After over the computed backoff', async () => {
    const delays: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      delays.push(ms);
    });
    const err = Object.assign(new Error('rl'), { retryable: true, retryAfterMs: 5000 });
    const fn = vi.fn().mockRejectedValue(err);
    await expect(
      withRetry(fn, { retries: 1, baseMs: 100, sleep, random: () => 0 }),
    ).rejects.toThrow('rl');
    expect(delays).toEqual([5000]); // max(backoff 100, retryAfterMs 5000)
  });

  it('parseRetryAfter handles delay-seconds, HTTP-date, and junk', () => {
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
    const ms = parseRetryAfter(new Date(Date.now() + 10_000).toUTCString())!;
    expect(ms).toBeGreaterThan(8_000);
    expect(ms).toBeLessThanOrEqual(10_000);
  });

  it('aborts the underlying call via AbortSignal on timeout', async () => {
    let captured: AbortSignal | undefined;
    const hang = (signal?: AbortSignal) => {
      captured = signal;
      return new Promise<string>(() => {}); // never resolves
    };
    await expect(
      withRetry(hang, { retries: 0, baseMs: 1, timeoutMs: 20, sleep: noSleep }),
    ).rejects.toThrow(/timeout/i);
    expect(captured?.aborted).toBe(true);
  });
});
