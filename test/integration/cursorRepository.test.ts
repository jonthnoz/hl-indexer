import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startMemMongo, stopMemMongo, clearCollections } from '../helpers/memMongo.js';
import { getCursor, saveCursor } from '../../src/persistence/cursorRepository.js';

beforeAll(startMemMongo);
afterAll(stopMemMongo);
afterEach(clearCollections);

const WALLET = '0x30d83d444e230f652e2c62cb5697c8dad503987b';

describe('cursorRepository', () => {
  it('returns null when no cursor exists', async () => {
    expect(await getCursor(WALLET)).toBeNull();
  });

  it('round-trips a saved cursor', async () => {
    await saveCursor(WALLET, { lastTime: 1700, seenHashesAtLastTime: ['0xa', '0xb'] });
    expect(await getCursor(WALLET)).toEqual({
      lastTime: 1700,
      seenHashesAtLastTime: ['0xa', '0xb'],
    });
  });

  it('overwrites an existing cursor', async () => {
    await saveCursor(WALLET, { lastTime: 100, seenHashesAtLastTime: ['0xa'] });
    await saveCursor(WALLET, { lastTime: 200, seenHashesAtLastTime: ['0xc'] });
    expect(await getCursor(WALLET)).toEqual({ lastTime: 200, seenHashesAtLastTime: ['0xc'] });
  });

  it('keys on a lowercased wallet address', async () => {
    await saveCursor(WALLET.toUpperCase().replace('0X', '0x'), {
      lastTime: 5,
      seenHashesAtLastTime: [],
    });
    expect(await getCursor(WALLET)).toEqual({ lastTime: 5, seenHashesAtLastTime: [] });
  });
});
