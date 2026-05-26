import { describe, expect, it, vi } from 'vitest';
import { createSystemTxsResolver } from '../../src/resolver/systemTxsResolver.js';
import { createBlockScanResolver } from '../../src/resolver/blockScanResolver.js';
import { createEvmResolver } from '../../src/resolver/evmResolver.js';
import type { WindowContext } from '../../src/resolver/blockWindow.js';
import { RpcError, type RawTx } from '../../src/clients/evmRpc.js';

// Golden ERC20 system tx (block 0x223855d idx 0), as returned by the system_txs method.
const erc20Raw: RawTx = {
  hash: '0xb70ccf5c2270088b48201426dc53e5a054addad7985d02951d153702daf8aca0', // official
  from: '0x200000000000000000000000000000000000007c',
  to: '0x000000000000780555bd0bca3791f89f9542c2d6',
  value: 0n,
  input:
    '0xa9059cbb000000000000000000000000d085372b7139b7e8fdd80240d7ecbde3c01a58c100000000000000000000000000000000000000000000000f35669c2753b57400',
  gasPrice: 0n,
  nonce: 0x129abn,
  gas: 0x30d40n,
  txIndex: 0,
  blockNumber: 0x223855d,
};
const ERC20_NANORETH = '0xcfda6bfd67da6a760b620c237bc39944082608466800ceedaa9ed867090f2fea';

describe('systemTxsResolver', () => {
  it('recomputes the nanoreth hash and reads through the official hash', async () => {
    const rpc = { getSystemTxsByBlockNumber: vi.fn().mockResolvedValue([erc20Raw]) };
    const r = createSystemTxsResolver(rpc, 999);
    const [tx] = await r.enumerate(0x223855d);
    expect(r.source).toBe('system_txs');
    expect(tx!.nanorethHash).toBe(ERC20_NANORETH);
    expect(tx!.officialHash).toBe(erc20Raw.hash);
    expect(tx!.txIndex).toBe(0);
  });
});

describe('blockScanResolver', () => {
  it('keeps only gasPrice==0 txs and reads the nanoreth hash directly', async () => {
    const regular: RawTx = { ...erc20Raw, hash: '0xregular', gasPrice: 100n, txIndex: 1 };
    const systemNanoreth: RawTx = { ...erc20Raw, hash: '0xcfda', gasPrice: 0n, txIndex: 0 };
    const rpc = {
      getBlockWithTxs: vi.fn().mockResolvedValue({
        number: 0x223855d,
        timestamp: 1,
        transactions: [systemNanoreth, regular],
      }),
    };
    const r = createBlockScanResolver(rpc);
    const out = await r.enumerate(0x223855d);
    expect(r.source).toBe('block_scan');
    expect(out).toHaveLength(1);
    expect(out[0]!.nanorethHash).toBe('0xcfda');
    expect(out[0]!.officialHash).toBeNull();
    expect(out[0]!.source).toBe('block_scan');
  });

  it('returns [] for a present block with no gasPrice==0 txs (no fallback on empty)', async () => {
    const regular: RawTx = { ...erc20Raw, gasPrice: 100n };
    const rpc = {
      getBlockWithTxs: vi
        .fn()
        .mockResolvedValue({ number: 5, timestamp: 1, transactions: [regular] }),
    };
    expect(await createBlockScanResolver(rpc).enumerate(5)).toEqual([]);
  });

  it('throws on an unreadable (null) block so systemTxsInRange can fall back', async () => {
    const rpc = { getBlockWithTxs: vi.fn().mockResolvedValue(null) };
    await expect(createBlockScanResolver(rpc).enumerate(1)).rejects.toThrow();
  });
});

type BlockWithTxs = { number: number; timestamp: number; transactions: RawTx[] } | null;
const baseRpc = () => ({
  headBlockNumber: vi.fn(async () => 100),
  getBlockHeader: vi.fn(
    async (b: number): Promise<{ number: number; timestamp: number } | null> => ({
      number: b,
      timestamp: 1000 + 2 * b,
    }),
  ),
  getBlockWithTxs: vi.fn(
    async (_b: number): Promise<BlockWithTxs> => ({ number: 1, timestamp: 1, transactions: [] }),
  ),
  getSystemTxsByBlockNumber: vi.fn(async (_b: number): Promise<RawTx[]> => []),
  request: vi.fn(),
});

describe('evmResolver', () => {
  it('probes and uses the system_txs method when supported', async () => {
    const rpc = baseRpc();
    rpc.getSystemTxsByBlockNumber.mockResolvedValue([erc20Raw]);
    const resolver = await createEvmResolver({ primaryRpc: rpc, chainId: 999 });
    const txs = await resolver.systemTxsInRange(0x223855d, 0x223855d);
    expect(txs[0]!.officialHash).toBe(erc20Raw.hash); // system_txs path
    expect(txs[0]!.nanorethHash).toBe(ERC20_NANORETH);
  });

  it('falls back to block_scan when the endpoint lacks the method (-32601)', async () => {
    const rpc = baseRpc();
    rpc.getSystemTxsByBlockNumber.mockRejectedValue(new RpcError(-32601, 'Method not found'));
    rpc.getBlockWithTxs.mockResolvedValue({
      number: 5,
      timestamp: 1,
      transactions: [{ ...erc20Raw, hash: '0xnano', gasPrice: 0n }],
    });
    const resolver = await createEvmResolver({ primaryRpc: rpc, chainId: 999 });
    const txs = await resolver.systemTxsInRange(5, 5);
    expect(txs[0]!.officialHash).toBeNull(); // block_scan path
    expect(txs[0]!.nanorethHash).toBe('0xnano');
  });

  it('uses the fallback RPC when the primary errors on a block', async () => {
    const primary = baseRpc();
    primary.getSystemTxsByBlockNumber.mockImplementation(async (b: number) => {
      if (b === 7) throw new Error('primary boom');
      return [];
    });
    const fallback = baseRpc();
    fallback.getSystemTxsByBlockNumber.mockResolvedValue([erc20Raw]);
    const resolver = await createEvmResolver({
      primaryRpc: primary,
      fallbackRpc: fallback,
      chainId: 999,
    });
    const txs = await resolver.systemTxsInRange(7, 7);
    expect(txs[0]!.nanorethHash).toBe(ERC20_NANORETH);
  });

  it('falls back to the fallback when a block_scan primary returns null for a block (unreadable)', async () => {
    const primary = baseRpc();
    primary.getSystemTxsByBlockNumber.mockRejectedValue(new RpcError(-32601, 'Method not found')); // → block_scan
    primary.getBlockWithTxs.mockResolvedValue(null); // unreadable → enumerate throws → fall back
    const fallback = baseRpc();
    fallback.getSystemTxsByBlockNumber.mockRejectedValue(new RpcError(-32601, 'Method not found'));
    fallback.getBlockWithTxs.mockResolvedValue({
      number: 5,
      timestamp: 1,
      transactions: [{ ...erc20Raw, hash: '0xcfda', gasPrice: 0n, txIndex: 0, blockNumber: 5 }],
    });
    const resolver = await createEvmResolver({
      primaryRpc: primary,
      fallbackRpc: fallback,
      chainId: 999,
    });
    const txs = await resolver.systemTxsInRange(5, 5);
    expect(txs.map((t) => t.nanorethHash)).toContain('0xcfda'); // came from the fallback
    expect(txs[0]!.source).toBe('block_scan');
  });

  it('windowForTime returns a block window around the target time', async () => {
    const rpc = baseRpc();
    const resolver = await createEvmResolver({
      primaryRpc: rpc,
      chainId: 999,
      windowOpts: { lookbackBlocks: 1, lookaheadBlocks: 1 },
    });
    const win = await resolver.windowForTime(1_100_000); // ts 1100 → block 50
    expect(win).toEqual({ fromBlock: 49, toBlock: 51, mature: true });
  });

  it('windowForTime falls back to the fallback RPC when the primary header read throws', async () => {
    const primary = baseRpc();
    primary.getBlockHeader.mockImplementation(async () => {
      throw new Error('primary headers down');
    });
    const fallback = baseRpc();
    const resolver = await createEvmResolver({
      primaryRpc: primary,
      fallbackRpc: fallback,
      chainId: 999,
      windowOpts: { lookbackBlocks: 1, lookaheadBlocks: 1 },
    });
    const win = await resolver.windowForTime(1_100_000);
    expect(win).toEqual({ fromBlock: 49, toBlock: 51, mature: true });
    expect(fallback.getBlockHeader).toHaveBeenCalled();
  });

  it('windowForTime falls back when the primary returns a null header (pruned primary)', async () => {
    const primary = baseRpc();
    primary.getBlockHeader.mockResolvedValue(null);
    const fallback = baseRpc();
    const resolver = await createEvmResolver({
      primaryRpc: primary,
      fallbackRpc: fallback,
      chainId: 999,
      windowOpts: { lookbackBlocks: 1, lookaheadBlocks: 1 },
    });
    const win = await resolver.windowForTime(1_100_000);
    expect(win).toEqual({ fromBlock: 49, toBlock: 51, mature: true });
    expect(fallback.getBlockHeader).toHaveBeenCalled();
  });

  it('windowForTime throws when both primary and fallback fail to read headers', async () => {
    const primary = baseRpc();
    primary.getBlockHeader.mockImplementation(async () => {
      throw new Error('primary down');
    });
    const fallback = baseRpc();
    fallback.getBlockHeader.mockImplementation(async () => {
      throw new Error('fallback down');
    });
    const resolver = await createEvmResolver({
      primaryRpc: primary,
      fallbackRpc: fallback,
      chainId: 999,
    });
    await expect(resolver.windowForTime(1_100_000)).rejects.toThrow();
  });

  it('blockTimestampMs falls back to the fallback RPC when the primary header read fails', async () => {
    const primary = baseRpc();
    primary.getBlockHeader.mockImplementation(async () => {
      throw new Error('primary header down');
    });
    const fallback = baseRpc();
    fallback.getBlockHeader.mockResolvedValue({ number: 50, timestamp: 1700 });
    const resolver = await createEvmResolver({
      primaryRpc: primary,
      fallbackRpc: fallback,
      chainId: 999,
    });
    expect(await resolver.blockTimestampMs(50)).toBe(1_700_000);
  });

  it('blockTimestampMs returns null when the header is unavailable and there is no fallback', async () => {
    const primary = baseRpc();
    primary.getBlockHeader.mockImplementation(async () => {
      throw new Error('down');
    });
    const resolver = await createEvmResolver({ primaryRpc: primary, chainId: 999 });
    expect(await resolver.blockTimestampMs(50)).toBeNull();
  });

  it('blockTimestampMs reuses the cycle WindowContext memo instead of re-fetching the header', async () => {
    const rpc = baseRpc();
    const resolver = await createEvmResolver({ primaryRpc: rpc, chainId: 999 });
    rpc.getBlockHeader.mockClear();
    const ctx: WindowContext = { headerCache: new Map([[50, 1700]]) }; // seconds, as findBlockWindow stores
    expect(await resolver.blockTimestampMs(50, ctx)).toBe(1_700_000);
    expect(rpc.getBlockHeader).not.toHaveBeenCalled();
  });

  it('blockTimestampMs populates the WindowContext memo on a miss', async () => {
    const rpc = baseRpc(); // getBlockHeader(b) → ts 1000 + 2b
    const resolver = await createEvmResolver({ primaryRpc: rpc, chainId: 999 });
    const ctx: WindowContext = { headerCache: new Map() };
    expect(await resolver.blockTimestampMs(50, ctx)).toBe(1_100_000); // 1000 + 2*50 = 1100s
    expect(ctx.headerCache.get(50)).toBe(1100); // cached in seconds for later reuse
  });
});
