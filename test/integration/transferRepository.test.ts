import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startMemMongo, stopMemMongo, clearCollections } from '../helpers/memMongo.js';
import { TransferModel } from '../../src/persistence/models/transfer.model.js';
import {
  findByAnyHash,
  findByWallet,
  findPending,
  findUsedEvmHashes,
  incrementResolveAttempt,
  markMatched,
  markUnresolved,
  upsertPending,
  type NewTransferInput,
} from '../../src/persistence/transferRepository.js';

beforeAll(async () => {
  await startMemMongo();
  await TransferModel.syncIndexes();
});
afterAll(stopMemMongo);
afterEach(clearCollections);

const newTransfer = (over: Partial<NewTransferInput> = {}): NewTransferInput => ({
  hlTxHash: '0xhl1',
  wallet: '0x30d83d444e230f652e2c62cb5697c8dad503987b',
  sender: '0x30d83d444e230f652e2c62cb5697c8dad503987b',
  receiver: '0x30d83d444e230f652e2c62cb5697c8dad503987b',
  hlDestination: '0x2222222222222222222222222222222222222222',
  hlToken: 'HYPE',
  hlTokenIndex: 150,
  evmContract: null,
  isNative: true,
  amount: '0.05104899',
  amountWei: '51048990000000000',
  usdcValue: '99.9',
  fee: '0.0',
  nativeTokenFee: '0.0',
  hlTime: new Date(1_773_696_947_639),
  ...over,
});

const matched = {
  evmTxHash: '0x6928',
  evmOfficialTxHash: '0x809c',
  evmHashSource: 'system_txs' as const,
  evmBlockNumber: 0x1c8be88,
  evmBlockTime: new Date(1_773_696_948_000),
  ambiguousMatch: false,
};

describe('transferRepository', () => {
  it('upsertPending inserts a pending record', async () => {
    await upsertPending(newTransfer());
    const doc = await findByAnyHash('0xhl1');
    expect(doc?.status).toBe('pending');
    expect(doc?.isNative).toBe(true);
    expect(doc?.amountWei).toBe('51048990000000000');
  });

  it('upsertPending is idempotent and never reverts a resolved record', async () => {
    await upsertPending(newTransfer());
    await markMatched('0xhl1', matched);
    await upsertPending(newTransfer()); // re-ingested on a restart
    expect(await TransferModel.countDocuments()).toBe(1);
    expect((await findByAnyHash('0xhl1'))?.status).toBe('matched');
  });

  it('findPending returns only pending, oldest hlTime first', async () => {
    await upsertPending(newTransfer({ hlTxHash: '0xa', hlTime: new Date(300) }));
    await upsertPending(newTransfer({ hlTxHash: '0xb', hlTime: new Date(100) }));
    await upsertPending(newTransfer({ hlTxHash: '0xc', hlTime: new Date(200) }));
    await markMatched('0xc', matched);
    const pending = await findPending();
    expect(pending.map((p) => p.hlTxHash)).toEqual(['0xb', '0xa']);
  });

  it('markMatched sets evm fields, status and matchedAt', async () => {
    await upsertPending(newTransfer());
    await markMatched('0xhl1', { ...matched, ambiguousMatch: true });
    const doc = await findByAnyHash('0xhl1');
    expect(doc?.status).toBe('matched');
    expect(doc?.evmTxHash).toBe('0x6928');
    expect(doc?.evmOfficialTxHash).toBe('0x809c');
    expect(doc?.evmHashSource).toBe('system_txs');
    expect(doc?.evmBlockNumber).toBe(0x1c8be88);
    expect(doc?.ambiguousMatch).toBe(true);
    expect(doc?.matchedAt).toBeInstanceOf(Date);
  });

  it('markUnresolved sets status', async () => {
    await upsertPending(newTransfer());
    await markUnresolved('0xhl1');
    expect((await findByAnyHash('0xhl1'))?.status).toBe('unresolved');
  });

  it('incrementResolveAttempt increments and returns the new count', async () => {
    await upsertPending(newTransfer());
    expect(await incrementResolveAttempt('0xhl1')).toBe(1);
    expect(await incrementResolveAttempt('0xhl1')).toBe(2);
  });

  it('findByWallet returns the wallet transfers (newest first), case-insensitive', async () => {
    await upsertPending(newTransfer({ hlTxHash: '0xa', hlTime: new Date(100) }));
    await upsertPending(newTransfer({ hlTxHash: '0xb', hlTime: new Date(200) }));
    await upsertPending(
      newTransfer({ hlTxHash: '0xc', wallet: '0x4f0a01badaa24f762cee620883f16c4460c06be0' }),
    );
    const out = await findByWallet('0x30D83D444E230F652E2C62CB5697C8DAD503987B', { limit: 10 });
    expect(out.map((d) => d.hlTxHash)).toEqual(['0xb', '0xa']);
  });

  it('findByWallet paginates with limit + skip', async () => {
    for (let i = 0; i < 5; i++) {
      await upsertPending(newTransfer({ hlTxHash: `0x${i}`, hlTime: new Date(i * 10) }));
    }
    const page = await findByWallet(newTransfer().wallet, { limit: 2, skip: 2 });
    expect(page).toHaveLength(2);
  });

  it('findByAnyHash matches either hlTxHash or evmTxHash', async () => {
    await upsertPending(newTransfer());
    await markMatched('0xhl1', matched);
    expect((await findByAnyHash('0xhl1'))?.hlTxHash).toBe('0xhl1');
    expect((await findByAnyHash('0x6928'))?.hlTxHash).toBe('0xhl1');
    expect(await findByAnyHash('0xnope')).toBeNull();
  });

  it('findUsedEvmHashes lowercases the query and returns only matched (non-pending) hashes', async () => {
    expect(await findUsedEvmHashes([])).toEqual(new Set());

    await upsertPending(newTransfer({ hlTxHash: '0xa' }));
    await markMatched('0xa', matched); // stores evmTxHash '0x6928'
    await upsertPending(newTransfer({ hlTxHash: '0xb' })); // pending → evmTxHash null, ignored

    // Mixed-case input must still match the stored lowercase hash; unused hashes are excluded.
    expect(await findUsedEvmHashes(['0X6928', '0xUNUSED'])).toEqual(new Set(['0x6928']));
  });

  it('enforces a unique index on hlTxHash', async () => {
    await TransferModel.create({ ...newTransfer(), status: 'pending' });
    await expect(TransferModel.create({ ...newTransfer(), status: 'pending' })).rejects.toThrow();
  });

  it('enforces a partial unique index on non-null evmTxHash, but allows many null (pending)', async () => {
    // Many pending records (evmTxHash null) coexist — the partial filter excludes nulls.
    await upsertPending(newTransfer({ hlTxHash: '0xa' }));
    await upsertPending(newTransfer({ hlTxHash: '0xb' }));
    await upsertPending(newTransfer({ hlTxHash: '0xc' }));
    expect(await TransferModel.countDocuments({ status: 'pending' })).toBe(3);

    // Two distinct records can never carry the same non-null evmTxHash.
    await markMatched('0xa', { ...matched, evmTxHash: '0xdup' });
    await expect(markMatched('0xb', { ...matched, evmTxHash: '0xdup' })).rejects.toThrow();
  });
});
