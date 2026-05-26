import { describe, expect, it, vi } from 'vitest';
import { createHyperliquidClient, INFO_WEIGHT } from '../../src/clients/hyperliquidClient.js';

const ok = (data: unknown) =>
  ({ ok: true, status: 200, json: async () => data }) as unknown as Response;
const fail = (status: number) =>
  ({ ok: false, status, json: async () => ({}) }) as unknown as Response;

const retry = { retries: 3, baseMs: 1, sleep: () => Promise.resolve() };

describe('hyperliquidClient', () => {
  it('posts the correct userNonFundingLedgerUpdates body and parses rows', async () => {
    const rows = [{ time: 1, hash: '0xa', delta: { type: 'send' } }];
    const fetchFn = vi.fn().mockResolvedValue(ok(rows));
    const client = createHyperliquidClient({ infoUrl: 'https://hl/info', fetchFn, retry });

    const out = await client.userNonFundingLedgerUpdates('0xUser', 100);

    expect(out).toEqual(rows);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://hl/info');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      type: 'userNonFundingLedgerUpdates',
      user: '0xUser',
      startTime: 100,
    });
  });

  it('includes endTime when provided', async () => {
    const fetchFn = vi.fn().mockResolvedValue(ok([]));
    const client = createHyperliquidClient({ infoUrl: 'https://hl/info', fetchFn, retry });
    await client.userNonFundingLedgerUpdates('0xU', 1, 999);
    expect(JSON.parse(fetchFn.mock.calls[0]![1].body)).toEqual({
      type: 'userNonFundingLedgerUpdates',
      user: '0xU',
      startTime: 1,
      endTime: 999,
    });
  });

  it('fetches spotMeta', async () => {
    const meta = { tokens: [{ name: 'HYPE', index: 150, weiDecimals: 8, evmContract: null }] };
    const fetchFn = vi.fn().mockResolvedValue(ok(meta));
    const client = createHyperliquidClient({ infoUrl: 'https://hl/info', fetchFn, retry });
    expect(await client.spotMeta()).toEqual(meta);
    expect(JSON.parse(fetchFn.mock.calls[0]![1].body)).toEqual({ type: 'spotMeta' });
  });

  it('retries on a transient non-ok response, then succeeds', async () => {
    const fetchFn = vi.fn().mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(ok([]));
    const client = createHyperliquidClient({ infoUrl: 'https://hl/info', fetchFn, retry });
    await expect(client.userNonFundingLedgerUpdates('0xU', 0)).resolves.toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('throws after exhausting retries on persistent failure', async () => {
    const fetchFn = vi.fn().mockResolvedValue(fail(500));
    const client = createHyperliquidClient({ infoUrl: 'https://hl/info', fetchFn, retry });
    await expect(client.spotMeta()).rejects.toThrow();
    expect(fetchFn).toHaveBeenCalledTimes(4); // retries(3) + 1
  });

  it('acquires INFO_WEIGHT permits per request', async () => {
    const acquire = vi.fn().mockResolvedValue(undefined);
    const fetchFn = vi.fn().mockResolvedValue(ok({ tokens: [] }));
    const client = createHyperliquidClient({
      infoUrl: 'https://hl/info',
      fetchFn,
      retry,
      rateLimiter: { acquire },
    });
    await client.spotMeta();
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire).toHaveBeenCalledWith(INFO_WEIGHT);
  });

  it('acquires once per attempt, including retries', async () => {
    const acquire = vi.fn().mockResolvedValue(undefined);
    const fetchFn = vi.fn().mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(ok([]));
    const client = createHyperliquidClient({
      infoUrl: 'https://hl/info',
      fetchFn,
      retry,
      rateLimiter: { acquire },
    });
    await client.userNonFundingLedgerUpdates('0xU', 0);
    expect(acquire).toHaveBeenCalledTimes(2);
  });
});
