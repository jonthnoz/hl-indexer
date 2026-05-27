import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { clearCollections, startMemMongo, stopMemMongo } from '../helpers/memMongo.js';
import { createApp } from '../../src/rest/app.js';
import { asyncHandler, errorMiddleware, HttpError } from '../../src/rest/errors.js';
import { TransferModel } from '../../src/persistence/models/transfer.model.js';
import {
  markMatched,
  upsertPending,
  type NewTransferInput,
} from '../../src/persistence/transferRepository.js';
import { saveCursor } from '../../src/persistence/cursorRepository.js';

const WALLET = '0x30d83d444e230f652e2c62cb5697c8dad503987b';
const OTHER = '0x4f0a01badaa24f762cee620883f16c4460c06be0';
const logger = { error: vi.fn(), info: vi.fn() };
const app = () => createApp({ wallets: [WALLET, OTHER], logger });

const transfer = (over: Partial<NewTransferInput> = {}): NewTransferInput => ({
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
  hlTime: new Date(1000),
  ...over,
});

beforeAll(async () => {
  await startMemMongo();
  await TransferModel.syncIndexes();
});
afterAll(stopMemMongo);
afterEach(async () => {
  await clearCollections();
  logger.error.mockClear();
  logger.info.mockClear();
});

describe('REST API', () => {
  it('GET /health reports status and per-wallet cursor lag', async () => {
    await saveCursor(WALLET, { lastTime: 500, seenHashesAtLastTime: ['0xa'] });
    const res = await request(app()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    const w = res.body.wallets.find((x: { wallet: string }) => x.wallet === WALLET);
    expect(w.lastTime).toBe(500);
    expect(typeof w.lagMs).toBe('number');
    // Poll-health (last successful poll) is distinct from event-lag (last ledger event).
    expect(w.lastPolledAt).not.toBeNull();
    expect(typeof w.pollLagMs).toBe('number');
    expect(w.pollLagMs).toBeLessThan(60_000); // just saved → fresh
    const other = res.body.wallets.find((x: { wallet: string }) => x.wallet === OTHER);
    expect(other.lastTime).toBeNull();
    expect(other.lastPolledAt).toBeNull();
    expect(other.pollLagMs).toBeNull();
  });

  it('GET /transfers requires a wallet query param', async () => {
    const res = await request(app()).get('/transfers');
    expect(res.status).toBe(400);
  });

  it('GET /transfers returns a wallet transfers, newest first', async () => {
    await upsertPending(transfer({ hlTxHash: '0xa', hlTime: new Date(100) }));
    await upsertPending(transfer({ hlTxHash: '0xb', hlTime: new Date(200) }));
    await upsertPending(transfer({ hlTxHash: '0xc', wallet: OTHER, hlTime: new Date(300) }));

    const res = await request(app()).get(`/transfers?wallet=${WALLET}`);
    expect(res.status).toBe(200);
    expect(res.body.transfers.map((t: { hlTxHash: string }) => t.hlTxHash)).toEqual(['0xb', '0xa']);
  });

  it('GET /transfers paginates with limit and skip', async () => {
    for (let i = 0; i < 5; i++) {
      await upsertPending(transfer({ hlTxHash: `0x${i}`, hlTime: new Date(i * 10) }));
    }
    const res = await request(app()).get(`/transfers?wallet=${WALLET}&limit=2&skip=2`);
    expect(res.body.transfers).toHaveLength(2);
  });

  it('GET /transfers/:hash resolves by hlTxHash and by evmTxHash, else 404', async () => {
    await upsertPending(transfer({ hlTxHash: '0xhlhash' }));
    await markMatched('0xhlhash', {
      evmTxHash: '0xevmhash',
      evmOfficialTxHash: '0xofficial',
      evmHashSource: 'system_txs',
      evmBlockNumber: 11,
      evmBlockTime: new Date(2000),
      ambiguousMatch: false,
    });

    expect((await request(app()).get('/transfers/0xhlhash')).body.hlTxHash).toBe('0xhlhash');
    expect((await request(app()).get('/transfers/0xevmhash')).body.hlTxHash).toBe('0xhlhash');
    expect((await request(app()).get('/transfers/0xnope')).status).toBe(404);
  });

  it('GET /transfers/:hash is case-insensitive on the hash', async () => {
    await upsertPending(transfer({ hlTxHash: '0xhlhash' }));
    await markMatched('0xhlhash', {
      evmTxHash: '0xevmhash',
      evmOfficialTxHash: '0xofficial',
      evmHashSource: 'system_txs',
      evmBlockNumber: 11,
      evmBlockTime: new Date(2000),
      ambiguousMatch: false,
    });
    // Mixed/upper-case input must still resolve the stored lowercase record.
    expect((await request(app()).get('/transfers/0xHLHASH')).body.hlTxHash).toBe('0xhlhash');
    expect((await request(app()).get('/transfers/0xEVMHASH')).body.hlTxHash).toBe('0xhlhash');
  });

  it('GET /transfers rejects a malformed wallet address with 400', async () => {
    const res = await request(app()).get('/transfers?wallet=notanaddress');
    expect(res.status).toBe(400);
  });

  it('GET /transfers clamps negative/NaN limit and skip instead of passing them through', async () => {
    for (let i = 0; i < 3; i++) {
      await upsertPending(transfer({ hlTxHash: `0x${i}`, hlTime: new Date(i * 10) }));
    }
    const res = await request(app()).get(`/transfers?wallet=${WALLET}&limit=-5&skip=abc`);
    expect(res.status).toBe(200);
    expect(res.body.transfers).toHaveLength(3); // limit→default, skip→0
  });

  it('GET /transfers clamps limit=0 to 1 (never Mongoose-unbounded .limit(0))', async () => {
    for (let i = 0; i < 3; i++) {
      await upsertPending(transfer({ hlTxHash: `0x${i}`, hlTime: new Date(i * 10) }));
    }
    const res = await request(app()).get(`/transfers?wallet=${WALLET}&limit=0`);
    expect(res.status).toBe(200);
    expect(res.body.transfers).toHaveLength(1); // clamped to 1, not "all"
  });

  it('returns a JSON 404 for an unmatched route (not an HTML default)', async () => {
    const res = await request(app()).get('/no-such-route');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.error).toBe('not found');
  });

  it('sets hardening headers and hides the framework banner', async () => {
    const res = await request(app()).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('emits a structured access log once per response', async () => {
    await request(app()).get('/health');
    expect(logger.info).toHaveBeenCalledWith(
      'request',
      expect.objectContaining({ method: 'GET', path: '/health', status: 200 }),
    );
  });

  it('does not leak Mongo internals (_id/__v) on either transfer endpoint', async () => {
    await upsertPending(transfer({ hlTxHash: '0xhlhash' }));
    await markMatched('0xhlhash', {
      evmTxHash: '0xevmhash',
      evmOfficialTxHash: '0xofficial',
      evmHashSource: 'system_txs',
      evmBlockNumber: 11,
      evmBlockTime: new Date(2000),
      ambiguousMatch: false,
    });

    const list = await request(app()).get(`/transfers?wallet=${WALLET}`);
    expect(list.body.transfers[0]).not.toHaveProperty('_id');
    expect(list.body.transfers[0]).not.toHaveProperty('__v');

    const one = await request(app()).get('/transfers/0xhlhash');
    expect(one.body).not.toHaveProperty('_id');
    expect(one.body).not.toHaveProperty('__v');
  });
});

describe('errorMiddleware', () => {
  it('logs and returns a generic 500 for an unexpected error (no internal leak)', async () => {
    const log = { error: vi.fn() };
    const a = express();
    a.get(
      '/boom',
      asyncHandler(async () => {
        throw new Error('secret connection string at 10.0.0.1');
      }),
    );
    a.use(errorMiddleware(log));
    const res = await request(a).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Internal Server Error');
    expect(JSON.stringify(res.body)).not.toContain('secret');
    expect(log.error).toHaveBeenCalledOnce();
  });

  it('returns an HttpError message as-is and does not log it', async () => {
    const log = { error: vi.fn() };
    const a = express();
    a.get(
      '/bad',
      asyncHandler(async () => {
        throw new HttpError(400, 'wallet required');
      }),
    );
    a.use(errorMiddleware(log));
    const res = await request(a).get('/bad');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('wallet required');
    expect(log.error).not.toHaveBeenCalled();
  });
});
