import { describe, expect, it, vi } from 'vitest';
import { runIngestionPass, runLoop } from '../../src/worker.js';
import type { IngestionResult } from '../../src/pipeline/ingestion.js';

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const noPage: IngestionResult = { rowCount: 0, bridgeCount: 0, fullPage: false };
const instantSleep = () => Promise.resolve();

describe('runIngestionPass', () => {
  it('isolates per-wallet failures and still ingests the rest', async () => {
    const ingest = vi.fn(async (w: string) => {
      if (w === 'B') throw new Error('boom');
      return noPage;
    });
    await runIngestionPass(['A', 'B', 'C'], ingest, () => false, silentLogger);
    expect(ingest.mock.calls.map((c) => c[0])).toEqual(['A', 'B', 'C']);
    expect(silentLogger.error).toHaveBeenCalledWith(
      'ingestion failed',
      expect.objectContaining({ wallet: 'B' }),
    );
  });

  it('drains a wallet while pages are full (bounded), then moves on', async () => {
    let n = 0;
    const ingest = vi.fn(
      async (): Promise<IngestionResult> => ({
        rowCount: 2000,
        bridgeCount: 0,
        fullPage: ++n < 3,
      }),
    );
    await runIngestionPass(['A'], ingest, () => false, silentLogger);
    expect(ingest).toHaveBeenCalledTimes(3); // full, full, not-full
  });

  it('stops between wallets when shouldStop turns true', async () => {
    const seen: string[] = [];
    const ingest = vi.fn(async (w: string) => {
      seen.push(w);
      return noPage;
    });
    let calls = 0;
    const shouldStop = () => ++calls > 1; // stop after the first wallet's pre-check passes
    await runIngestionPass(['A', 'B', 'C'], ingest, shouldStop, silentLogger);
    expect(seen.length).toBeLessThan(3);
  });
});

describe('runLoop', () => {
  it('logs a cycle error and continues (never rejects)', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let n = 0;
    const cycle = vi.fn(async () => {
      n++;
      if (n === 2) throw new Error('cycle boom');
    });
    await runLoop({
      cycle,
      shouldStop: () => n >= 3,
      intervalMs: 1,
      logger,
      label: 'resolution',
      sleep: instantSleep,
    });
    expect(cycle).toHaveBeenCalledTimes(3);
    expect(logger.error).toHaveBeenCalledWith(
      'resolution cycle failed',
      expect.objectContaining({ error: expect.stringContaining('cycle boom') }),
    );
  });

  it('exits promptly once shouldStop is true', async () => {
    const cycle = vi.fn(async () => {});
    let calls = 0;
    await runLoop({
      cycle,
      shouldStop: () => ++calls > 1, // false on entry, true after first cycle
      intervalMs: 1,
      logger: silentLogger,
      label: 'ingestion',
      sleep: instantSleep,
    });
    expect(cycle).toHaveBeenCalledTimes(1);
  });
});
