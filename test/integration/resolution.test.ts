import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { clearCollections, startMemMongo, stopMemMongo } from '../helpers/memMongo.js';
import { runResolutionCycle } from '../../src/pipeline/resolution.js';
import { createEvmResolver } from '../../src/resolver/evmResolver.js';
import type { EvmRpc, RawTx } from '../../src/clients/evmRpc.js';
import { TransferModel } from '../../src/persistence/models/transfer.model.js';
import {
  findByAnyHash,
  upsertPending,
  type NewTransferInput,
} from '../../src/persistence/transferRepository.js';
import type { SystemTx } from '../../src/domain/types.js';

const WALLET = '0x30d83d444e230f652e2c62cb5697c8dad503987b';

beforeAll(async () => {
  await startMemMongo();
  await TransferModel.syncIndexes();
});
afterAll(stopMemMongo);
afterEach(clearCollections);

const pendingHype = (over: Partial<NewTransferInput> = {}): NewTransferInput => ({
  hlTxHash: '0xhl',
  wallet: WALLET,
  sender: WALLET,
  receiver: WALLET,
  hlDestination: '0x2222222222222222222222222222222222222222',
  hlToken: 'HYPE',
  hlTokenIndex: 150,
  evmContract: null,
  isNative: true,
  amount: '0.05104899',
  amountWei: '51048990000000000',
  usdcValue: null,
  fee: '0',
  nativeTokenFee: '0',
  hlTime: new Date(1_773_696_947_639),
  ...over,
});

const nativeSystemTx = (over: Partial<SystemTx> = {}): SystemTx => ({
  blockNumber: 11,
  txIndex: 0,
  from: '0x2222222222222222222222222222222222222222',
  to: WALLET,
  value: 51048990000000000n,
  input: '0x',
  gasPrice: 0n,
  nonce: 1n,
  gas: 30000n,
  nanorethHash: '0x6928',
  officialHash: '0x809c',
  source: 'system_txs',
  ...over,
});

const resolverReturning = (txs: SystemTx[]) => ({
  windowForTime: vi.fn(async () => ({ fromBlock: 10, toBlock: 12, mature: true })),
  systemTxsInRange: vi.fn(async () => txs),
  blockTimestampMs: vi.fn(async () => 1_773_696_948_000),
});

describe('runResolutionCycle', () => {
  it('matches a pending HYPE transfer to its native system tx', async () => {
    await upsertPending(pendingHype());
    const res = await runResolutionCycle({
      resolver: resolverReturning([nativeSystemTx()]),
      maxAttempts: 5,
    });

    expect(res.matched).toBe(1);
    const doc = await findByAnyHash('0xhl');
    expect(doc?.status).toBe('matched');
    expect(doc?.evmTxHash).toBe('0x6928');
    expect(doc?.evmOfficialTxHash).toBe('0x809c');
    expect(doc?.evmHashSource).toBe('system_txs');
    expect(doc?.evmBlockNumber).toBe(11);
    expect(doc?.evmBlockTime).toBeInstanceOf(Date);
    expect(doc?.ambiguousMatch).toBe(false);
  });

  it('records evmHashSource block_scan and null official hash when officialHash is null', async () => {
    await upsertPending(pendingHype());
    const tx = nativeSystemTx({ nanorethHash: '0xnano', officialHash: null, source: 'block_scan' });
    await runResolutionCycle({ resolver: resolverReturning([tx]), maxAttempts: 5 });
    const doc = await findByAnyHash('0xhl');
    expect(doc?.evmHashSource).toBe('block_scan');
    expect(doc?.evmOfficialTxHash).toBeNull();
  });

  it('flags a collision: 2 identical pending, 2 system txs → both matched, distinct hashes, ambiguous', async () => {
    await upsertPending(pendingHype({ hlTxHash: '0xA', hlTime: new Date(100) }));
    await upsertPending(pendingHype({ hlTxHash: '0xB', hlTime: new Date(200) }));
    const txs = [
      nativeSystemTx({ txIndex: 0, nanorethHash: '0xt0' }),
      nativeSystemTx({ txIndex: 1, nanorethHash: '0xt1' }),
    ];
    const res = await runResolutionCycle({ resolver: resolverReturning(txs), maxAttempts: 5 });

    expect(res.matched).toBe(2);
    const a = await findByAnyHash('0xA');
    const b = await findByAnyHash('0xB');
    expect(a?.evmTxHash).toBe('0xt0'); // earlier hlTime → first by (block,txIndex)
    expect(b?.evmTxHash).toBe('0xt1');
    expect(a?.ambiguousMatch).toBe(true);
    expect(b?.ambiguousMatch).toBe(true);
  });

  it('does not reuse an EVM tx already matched in a previous cycle', async () => {
    await upsertPending(pendingHype({ hlTxHash: '0xA', hlTime: new Date(100) }));
    await runResolutionCycle({
      resolver: resolverReturning([nativeSystemTx({ nanorethHash: '0xonly' })]),
      maxAttempts: 5,
    });
    // New pending of the same identity; the only candidate tx is already used.
    await upsertPending(pendingHype({ hlTxHash: '0xB', hlTime: new Date(200) }));
    const res = await runResolutionCycle({
      resolver: resolverReturning([nativeSystemTx({ nanorethHash: '0xonly' })]),
      maxAttempts: 5,
    });
    expect(res.matched).toBe(0);
    expect((await findByAnyHash('0xB'))?.status).toBe('pending');
  });

  it('leaves unmatched pending as pending and increments attempts; marks unresolved past the budget', async () => {
    await upsertPending(pendingHype());
    const emptyResolver = resolverReturning([]);
    await runResolutionCycle({ resolver: emptyResolver, maxAttempts: 2 });
    expect((await findByAnyHash('0xhl'))?.status).toBe('pending');
    await runResolutionCycle({ resolver: emptyResolver, maxAttempts: 2 });
    expect((await findByAnyHash('0xhl'))?.status).toBe('unresolved');
  });

  it('retires a corrupt-amount record immediately (no budget, no RPC) without aborting the batch', async () => {
    await upsertPending(pendingHype({ hlTxHash: '0xgood', hlTime: new Date(100) }));
    await upsertPending(
      pendingHype({ hlTxHash: '0xbad', hlTime: new Date(50), amountWei: 'not-a-number' }),
    );
    const resolver = resolverReturning([nativeSystemTx()]);
    const res = await runResolutionCycle({ resolver, maxAttempts: 5 });

    // Good one matched; corrupt one terminal-unresolved with the budget untouched.
    expect(res).toEqual({ matched: 1, unresolved: 1, stillPending: 0 });
    expect((await findByAnyHash('0xgood'))?.status).toBe('matched');
    const bad = await findByAnyHash('0xbad');
    expect(bad?.status).toBe('unresolved');
    expect(bad?.resolveAttempts).toBe(0); // retired for corruption, not budget
    // Corrupt row (earlier hlTime) parsed before any RPC → never windowed.
    expect(resolver.windowForTime).toHaveBeenCalledTimes(1);
  });

  it('aborts the cycle on a windowForTime (infra) failure without touching the budget', async () => {
    await upsertPending(pendingHype());
    const resolver = {
      windowForTime: vi.fn(async () => {
        throw new Error('rpc down');
      }),
      systemTxsInRange: vi.fn(async () => []),
      blockTimestampMs: vi.fn(async () => 0),
    };
    await expect(runResolutionCycle({ resolver, maxAttempts: 2 })).rejects.toThrow('rpc down');
    const doc = await findByAnyHash('0xhl');
    expect(doc?.status).toBe('pending'); // untouched
    expect(doc?.resolveAttempts).toBe(0); // budget preserved through the outage
  });

  it('aborts the cycle on a systemTxsInRange (infra) failure without partial matching', async () => {
    await upsertPending(pendingHype());
    const resolver = {
      windowForTime: vi.fn(async () => ({ fromBlock: 10, toBlock: 12, mature: true })),
      systemTxsInRange: vi.fn(async () => {
        throw new Error('block fetch failed');
      }),
      blockTimestampMs: vi.fn(async () => 0),
    };
    await expect(runResolutionCycle({ resolver, maxAttempts: 2 })).rejects.toThrow(
      'block fetch failed',
    );
    const doc = await findByAnyHash('0xhl');
    expect(doc?.status).toBe('pending');
    expect(doc?.resolveAttempts).toBe(0);
  });

  it('does not burn budget while the window is immature; resolves once it matures', async () => {
    await upsertPending(pendingHype());
    // Immature window + no matching tx: must stay pending without consuming the budget.
    const resolver = {
      windowForTime: vi.fn(async () => ({ fromBlock: 10, toBlock: 12, mature: false })),
      systemTxsInRange: vi.fn(async () => [] as SystemTx[]),
      blockTimestampMs: vi.fn(async () => 1_773_696_948_000),
    };
    for (let i = 0; i < 3; i++) {
      const res = await runResolutionCycle({ resolver, maxAttempts: 2 });
      expect(res.stillPending).toBe(1);
    }
    let doc = await findByAnyHash('0xhl');
    expect(doc?.status).toBe('pending');
    expect(doc?.resolveAttempts).toBe(0); // immature non-match never consumed budget

    // Window matures and the system tx appears → matches.
    resolver.windowForTime.mockResolvedValue({ fromBlock: 10, toBlock: 12, mature: true });
    resolver.systemTxsInRange.mockResolvedValue([nativeSystemTx()]);
    const res = await runResolutionCycle({ resolver, maxAttempts: 2 });
    expect(res.matched).toBe(1);
    doc = await findByAnyHash('0xhl');
    expect(doc?.status).toBe('matched');
  });
});

// End-to-end through the REAL resolver + canonicalHash recompute (only the network
// boundary — a fake EvmRpc — is stubbed). Proves the persisted evmTxHash is the
// genuinely recomputed nanoreth hash, not a hand-fed literal.
describe('runResolutionCycle wired to the real resolver (golden ERC20)', () => {
  const GOLDEN_BLOCK = 0x223855d;
  const OFFICIAL = '0xb70ccf5c2270088b48201426dc53e5a054addad7985d02951d153702daf8aca0';
  const NANORETH = '0xcfda6bfd67da6a760b620c237bc39944082608466800ceedaa9ed867090f2fea';
  const FROM = '0x200000000000000000000000000000000000007c';
  const CONTRACT = '0x000000000000780555bd0bca3791f89f9542c2d6';
  const RECIPIENT = '0xd085372b7139b7e8fdd80240d7ecbde3c01a58c1';
  const AMOUNT = BigInt('0x0f35669c2753b57400');
  const goldenRaw: RawTx = {
    hash: OFFICIAL,
    from: FROM,
    to: CONTRACT,
    value: 0n,
    input:
      '0xa9059cbb000000000000000000000000d085372b7139b7e8fdd80240d7ecbde3c01a58c100000000000000000000000000000000000000000000000f35669c2753b57400',
    gasPrice: 0n,
    nonce: 0x129abn,
    gas: 0x30d40n,
    txIndex: 0,
    blockNumber: GOLDEN_BLOCK,
  };

  // Fake network: linear 1s/block timestamps; the golden block carries the golden tx.
  const fakeRpc: EvmRpc = {
    request: vi.fn(),
    headBlockNumber: vi.fn(async () => GOLDEN_BLOCK + 20),
    getBlockHeader: vi.fn(async (b: number) => ({ number: b, timestamp: b })),
    getBlockWithTxs: vi.fn(async () => null),
    getSystemTxsByBlockNumber: vi.fn(async (b: number) => (b === GOLDEN_BLOCK ? [goldenRaw] : [])),
  };

  it('persists the recomputed nanoreth hash + read-through official hash', async () => {
    await upsertPending({
      hlTxHash: '0xhl_erc20',
      wallet: WALLET,
      sender: WALLET,
      receiver: RECIPIENT,
      hlDestination: FROM, // == expected system-tx from
      hlToken: 'USDC',
      hlTokenIndex: 0,
      evmContract: CONTRACT,
      isNative: false,
      amount: '0',
      amountWei: AMOUNT.toString(),
      usdcValue: null,
      fee: '0',
      nativeTokenFee: '0',
      hlTime: new Date(GOLDEN_BLOCK * 1000), // targetSec = GOLDEN_BLOCK → window brackets it
    });

    const resolver = await createEvmResolver({ primaryRpc: fakeRpc, chainId: 999 });
    const res = await runResolutionCycle({ resolver, maxAttempts: 3 });

    expect(res.matched).toBe(1);
    const doc = await findByAnyHash('0xhl_erc20');
    expect(doc?.evmTxHash).toBe(NANORETH); // recomputed by the real canonicalHash
    expect(doc?.evmOfficialTxHash).toBe(OFFICIAL); // read through
    expect(doc?.evmHashSource).toBe('system_txs');
    expect(doc?.evmBlockNumber).toBe(GOLDEN_BLOCK);
  });
});
