import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { clearCollections, startMemMongo, stopMemMongo } from '../helpers/memMongo.js';
import { HL_PAGE_CAP, runIngestionCycle } from '../../src/pipeline/ingestion.js';
import { createTokenRegistry } from '../../src/registry/tokenRegistry.js';
import { getCursor } from '../../src/persistence/cursorRepository.js';
import { TransferModel } from '../../src/persistence/models/transfer.model.js';
import { findByAnyHash } from '../../src/persistence/transferRepository.js';
import type { LedgerRow, SpotToken } from '../../src/domain/types.js';

const WALLET = '0x30d83d444e230f652e2c62cb5697c8dad503987b';
const HYPE_SYS = '0x2222222222222222222222222222222222222222';
const UXPL_SYS = '0x2000000000000000000000000000000000000157';

const TOKENS: SpotToken[] = [
  { name: 'HYPE', index: 150, weiDecimals: 8, evmContract: null },
  {
    name: 'UXPL',
    index: 343,
    weiDecimals: 6,
    evmContract: { address: '0x33af', evm_extra_wei_decimals: 12 },
  },
  { name: 'MEME', index: 500, weiDecimals: 5, evmContract: null }, // unlinked
];

const registry = () => createTokenRegistry({ spotMeta: async () => ({ tokens: TOKENS }) });

const sendRow = (
  hash: string,
  time: number,
  over: Partial<LedgerRow['delta']> = {},
): LedgerRow => ({
  hash,
  time,
  delta: {
    type: 'send',
    token: 'HYPE',
    amount: '0.05104899',
    sourceDex: 'spot',
    destinationDex: 'spot',
    user: WALLET,
    destination: HYPE_SYS,
    usdcValue: '99.9',
    fee: '0.0',
    nativeTokenFee: '0.0',
    ...over,
  },
});

const deps = (rowsByStart: (startTime: number) => LedgerRow[]) => ({
  hlClient: {
    userNonFundingLedgerUpdates: vi.fn(async (_u: string, startTime: number) =>
      rowsByStart(startTime),
    ),
  },
  registry: registry(),
  fromTimeFor: () => 0,
});

beforeAll(async () => {
  await startMemMongo();
  await TransferModel.syncIndexes();
});
afterAll(stopMemMongo);
afterEach(clearCollections);

describe('runIngestionCycle', () => {
  it('persists an in-scope HYPE send as a pending transfer with normalized fields', async () => {
    const d = deps(() => [sendRow('0xbridge', 1_773_696_947_639)]);
    const res = await runIngestionCycle(WALLET, d);

    expect(res.bridgeCount).toBe(1);
    const doc = await findByAnyHash('0xbridge');
    expect(doc).toMatchObject({
      status: 'pending',
      wallet: WALLET,
      sender: WALLET,
      receiver: WALLET,
      hlToken: 'HYPE',
      isNative: true,
      evmContract: null,
      amountWei: '51048990000000000',
      hlDestination: HYPE_SYS,
    });
  });

  it('skips non-bridge rows', async () => {
    const d = deps(() => [
      sendRow('0xspotTransfer', 1, { type: 'spotTransfer' }),
      sendRow('0xperp', 2, { sourceDex: '' }),
      sendRow('0xtoWallet', 3, { destination: '0x20abcabcabcabcabcabcabcabcabcabcabcabcab' }),
      sendRow('0xunlinked', 4, {
        token: 'MEME',
        destination: '0x20000000000000000000000000000000000001f4',
      }),
    ]);
    const res = await runIngestionCycle(WALLET, d);
    expect(res.bridgeCount).toBe(0);
    expect(await TransferModel.countDocuments()).toBe(0);
  });

  it('matches an ERC20 (UXPL) bridge to its system address', async () => {
    const d = deps(() => [
      sendRow('0xuxpl', 10, { token: 'UXPL', amount: '3325.495671', destination: UXPL_SYS }),
    ]);
    await runIngestionCycle(WALLET, d);
    const doc = await findByAnyHash('0xuxpl');
    expect(doc?.isNative).toBe(false);
    expect(doc?.evmContract).toBe('0x33af');
    expect(doc?.amountWei).toBe('3325495671000000000000');
  });

  it('advances and persists the cursor to the max row time', async () => {
    const d = deps((start) => (start === 0 ? [sendRow('0xa', 100), sendRow('0xb', 200)] : []));
    await runIngestionCycle(WALLET, d);
    expect(await getCursor(WALLET)).toEqual({ lastTime: 200, seenHashesAtLastTime: ['0xb'] });
  });

  it('dedupes a same-ms boundary row across cycles (no reprocessing, no loss)', async () => {
    // Cycle 1 returns one bridge at T=100. Cycle 2 (startTime=100) re-delivers it
    // plus a NEW bridge also at T=100; the repeat must be skipped, the new one kept.
    const d = deps((start) =>
      start === 0 ? [sendRow('0xfirst', 100)] : [sendRow('0xfirst', 100), sendRow('0xsecond', 100)],
    );
    await runIngestionCycle(WALLET, d); // cycle 1
    const res2 = await runIngestionCycle(WALLET, d); // cycle 2

    expect(res2.bridgeCount).toBe(1); // only the new one processed
    expect(await TransferModel.countDocuments()).toBe(2); // first + second, no duplicate
    const cursor = await getCursor(WALLET);
    expect(cursor?.lastTime).toBe(100);
    expect([...cursor!.seenHashesAtLastTime].sort()).toEqual(['0xfirst', '0xsecond']);
  });

  it('resumes from the persisted cursor on the next cycle', async () => {
    const d = deps((start) => (start === 0 ? [sendRow('0xa', 500)] : []));
    await runIngestionCycle(WALLET, d);
    await runIngestionCycle(WALLET, d);
    // Second call must use startTime = 500 (the saved cursor), not 0.
    expect(d.hlClient.userNonFundingLedgerUpdates).toHaveBeenLastCalledWith(WALLET, 500);
  });

  it('handles a full 2000-row page with a same-ms boundary bridge (dedup, no loss)', async () => {
    const T = 100;
    // Non-bridge filler (legacy spotTransfer is out of scope) with distinct hashes.
    const filler = (i: number, time: number): LedgerRow =>
      sendRow(`0xfill${i}`, time, { type: 'spotTransfer' });

    const d = deps((start) => {
      if (start === 0) {
        // 1999 fillers (times < T) + 1 bridge at T → exactly HL_PAGE_CAP rows.
        const rows: LedgerRow[] = [];
        for (let i = 0; i < HL_PAGE_CAP - 1; i++) rows.push(filler(i, i % T));
        rows.push(sendRow('0xbridge1', T));
        return rows;
      }
      // Cycle 2 (startTime=T): re-delivers the boundary bridge + a NEW bridge at T,
      // padded with fresh fillers to a full page again.
      const rows: LedgerRow[] = [sendRow('0xbridge1', T), sendRow('0xbridge2', T)];
      for (let i = 0; i < HL_PAGE_CAP - 2; i++) rows.push(filler(10_000 + i, T + 1));
      return rows;
    });

    const res1 = await runIngestionCycle(WALLET, d);
    expect(res1.rowCount).toBe(HL_PAGE_CAP);
    expect(res1.fullPage).toBe(true);
    expect(res1.bridgeCount).toBe(1);

    const res2 = await runIngestionCycle(WALLET, d);
    expect(res2.bridgeCount).toBe(1); // bridge1 deduped, only bridge2 new

    expect(await TransferModel.countDocuments()).toBe(2); // bridge1 + bridge2, no duplicate
    const cursor = await getCursor(WALLET);
    expect(cursor?.lastTime).toBe(T + 1); // advanced past the boundary in cycle 2
  });

  it('reports fullPage=false when a full page is entirely already-seen (stops drain spin)', async () => {
    const T = 100;
    // A full HL_PAGE_CAP page, all rows pinned at the same ms T, distinct hashes.
    const page = (): LedgerRow[] => {
      const rows: LedgerRow[] = [];
      for (let i = 0; i < HL_PAGE_CAP; i++) {
        rows.push(sendRow(`0xseen${i}`, T, { type: 'spotTransfer' }));
      }
      return rows;
    };
    // Both cycles return the identical full page; cycle 2 (startTime=T) is all seen.
    const d = deps(() => page());

    const res1 = await runIngestionCycle(WALLET, d);
    expect(res1.fullPage).toBe(true); // first pass: nothing seen yet

    const res2 = await runIngestionCycle(WALLET, d);
    expect(res2.rowCount).toBe(HL_PAGE_CAP); // still a full page off the wire
    expect(res2.bridgeCount).toBe(0); // nothing new
    expect(res2.fullPage).toBe(false); // but no fresh rows → drain must not spin
  });
});
