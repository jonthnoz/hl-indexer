import { describe, expect, it, vi } from 'vitest';
import { createEvmRpc, RpcError } from '../../src/clients/evmRpc.js';

const rpcOk = (result: unknown) =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ jsonrpc: '2.0', id: 1, result }),
  }) as unknown as Response;
const rpcErr = (code: number, message = 'err') =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ jsonrpc: '2.0', id: 1, error: { code, message } }),
  }) as unknown as Response;
const httpFail = (status: number) =>
  ({ ok: false, status, json: async () => ({}) }) as unknown as Response;

const retry = { retries: 3, baseMs: 1, sleep: () => Promise.resolve() };
const make = (fetchFn: typeof fetch) => createEvmRpc({ url: 'https://evm', fetchFn, retry });

describe('evmRpc', () => {
  it('headBlockNumber parses eth_blockNumber hex', async () => {
    const fetchFn = vi.fn().mockResolvedValue(rpcOk('0x223855d'));
    expect(await make(fetchFn).headBlockNumber()).toBe(0x223855d);
    expect(JSON.parse(fetchFn.mock.calls[0]![1].body).method).toBe('eth_blockNumber');
  });

  it('getBlockHeader parses number + timestamp and requests header-only', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(rpcOk({ number: '0x1c8be88', timestamp: '0x69b877b4', transactions: [] }));
    const header = await make(fetchFn).getBlockHeader(0x1c8be88);
    expect(header).toEqual({ number: 0x1c8be88, timestamp: 0x69b877b4 });
    const body = JSON.parse(fetchFn.mock.calls[0]![1].body);
    expect(body.method).toBe('eth_getBlockByNumber');
    expect(body.params).toEqual(['0x1c8be88', false]);
  });

  it('getSystemTxsByBlockNumber returns parsed raw txs', async () => {
    const result = [
      {
        hash: '0xb70ccf5c2270088b48201426dc53e5a054addad7985d02951d153702daf8aca0',
        from: '0x200000000000000000000000000000000000007C',
        to: '0x000000000000780555BD0bcA3791f89f9542c2D6',
        value: '0x0',
        input: '0xa9059cbb00',
        gasPrice: '0x0',
        nonce: '0x129ab',
        gas: '0x30d40',
        transactionIndex: '0x0',
        blockNumber: '0x223855d',
      },
    ];
    const fetchFn = vi.fn().mockResolvedValue(rpcOk(result));
    const [tx] = await make(fetchFn).getSystemTxsByBlockNumber(0x223855d);
    expect(JSON.parse(fetchFn.mock.calls[0]![1].body).method).toBe('eth_getSystemTxsByBlockNumber');
    expect(tx!.value).toBe(0n);
    expect(tx!.gasPrice).toBe(0n);
    expect(tx!.nonce).toBe(0x129abn);
    expect(tx!.gas).toBe(0x30d40n);
    expect(tx!.txIndex).toBe(0);
    expect(tx!.blockNumber).toBe(0x223855d);
    expect(tx!.from).toBe('0x200000000000000000000000000000000000007c'); // lowercased
    expect(tx!.hash).toBe(result[0]!.hash);
  });

  it('getBlockWithTxs parses full transactions', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      rpcOk({
        number: '0x10',
        timestamp: '0x20',
        transactions: [
          {
            hash: '0xcfda',
            from: '0x2000000000000000000000000000000000000000',
            to: '0xabc',
            value: '0x0',
            input: '0x',
            gasPrice: '0x0',
            nonce: '0x1',
            gas: '0x5208',
            transactionIndex: '0x0',
            blockNumber: '0x10',
          },
        ],
      }),
    );
    const block = await make(fetchFn).getBlockWithTxs(0x10);
    expect(block!.number).toBe(0x10);
    expect(block!.transactions[0]!.gasPrice).toBe(0n);
    expect(JSON.parse(fetchFn.mock.calls[0]![1].body).params).toEqual(['0x10', true]);
  });

  it('throws a typed RpcError carrying the JSON-RPC error code', async () => {
    const fetchFn = vi.fn().mockResolvedValue(rpcErr(-32601, 'Method not found'));
    await expect(make(fetchFn).getSystemTxsByBlockNumber(1)).rejects.toMatchObject({
      code: -32601,
    } as Partial<RpcError>);
  });

  it('retries on transport (HTTP) failure then succeeds', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(httpFail(502))
      .mockResolvedValueOnce(rpcOk('0x5'));
    expect(await make(fetchFn).headBlockNumber()).toBe(5);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('fails fast (no retry) on a -32601 capability error', async () => {
    const fetchFn = vi.fn().mockResolvedValue(rpcErr(-32601, 'Method not found'));
    await expect(make(fetchFn).getSystemTxsByBlockNumber(1)).rejects.toMatchObject({
      code: -32601,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('fails fast (no retry) on an HTTP 4xx', async () => {
    const fetchFn = vi.fn().mockResolvedValue(httpFail(401));
    await expect(make(fetchFn).headBlockNumber()).rejects.toMatchObject({ status: 401 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('retries a transient -32603 internal error', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(rpcErr(-32603, 'internal'))
      .mockResolvedValueOnce(rpcOk('0x5'));
    expect(await make(fetchFn).headBlockNumber()).toBe(5);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('acquires a rate-limit permit per attempt (including retries)', async () => {
    const acquire = vi.fn().mockResolvedValue(undefined);
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(httpFail(502))
      .mockResolvedValueOnce(rpcOk('0x5'));
    const rpc = createEvmRpc({ url: 'https://evm', fetchFn, retry, rateLimiter: { acquire } });
    expect(await rpc.headBlockNumber()).toBe(5);
    expect(acquire).toHaveBeenCalledTimes(2); // initial attempt + 1 retry
    expect(acquire).toHaveBeenCalledWith(1);
  });

  it('composes a caller-provided beforeAttempt with the limiter (caller first, acquire last)', async () => {
    const order: string[] = [];
    const callerHook = vi.fn(async () => {
      order.push('caller');
    });
    const acquire = vi.fn(async () => {
      order.push('acquire');
    });
    const fetchFn = vi.fn().mockResolvedValue(rpcOk('0x1'));
    const rpc = createEvmRpc({
      url: 'https://evm',
      fetchFn,
      retry: { ...retry, beforeAttempt: callerHook },
      rateLimiter: { acquire },
    });
    await rpc.headBlockNumber();
    expect(callerHook).toHaveBeenCalledTimes(1);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['caller', 'acquire']);
  });

  it('does not count limiter wait against the per-attempt timeout', async () => {
    const acquire = vi.fn(() => new Promise<void>((r) => setTimeout(r, 30))); // 30ms > timeout
    const fetchFn = vi.fn().mockResolvedValue(rpcOk('0x1'));
    const rpc = createEvmRpc({
      url: 'https://evm',
      fetchFn,
      rateLimiter: { acquire },
      retry: { retries: 0, baseMs: 1, timeoutMs: 20, sleep: () => Promise.resolve() },
    });
    await expect(rpc.headBlockNumber()).resolves.toBe(1); // gate is outside the timeout
  });

  it('attaches a parsed Retry-After to the HttpResponseError', async () => {
    const res429 = {
      ok: false,
      status: 429,
      headers: { get: (k: string) => (k.toLowerCase() === 'retry-after' ? '2' : null) },
      json: async () => ({}),
    } as unknown as Response;
    const fetchFn = vi.fn().mockResolvedValue(res429);
    const rpc = createEvmRpc({
      url: 'https://evm',
      fetchFn,
      retry: { retries: 0, baseMs: 1, sleep: () => Promise.resolve() },
    });
    await expect(rpc.headBlockNumber()).rejects.toMatchObject({ status: 429, retryAfterMs: 2000 });
  });

  it('forwards an AbortSignal to fetch when a timeout is set', async () => {
    const fetchFn = vi.fn(async (_url: unknown, init: { signal?: AbortSignal }) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return rpcOk('0x1');
    }) as unknown as typeof fetch;
    await createEvmRpc({
      url: 'https://evm',
      fetchFn,
      retry: { ...retry, timeoutMs: 1000 },
    }).headBlockNumber();
    expect(fetchFn).toHaveBeenCalled();
  });
});
