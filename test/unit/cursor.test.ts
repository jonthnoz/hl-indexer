import { describe, expect, it } from 'vitest';
import { advanceCursor, filterUnseen, initialCursor } from '../../src/domain/cursor.js';
import type { Cursor, LedgerRow } from '../../src/domain/types.js';

const row = (hash: string, time: number): LedgerRow => ({ hash, time, delta: { type: 'send' } });

describe('initialCursor', () => {
  it('starts at fromTime with an empty seen set', () => {
    expect(initialCursor(1700)).toEqual({ lastTime: 1700, seenHashesAtLastTime: [] });
  });
});

describe('filterUnseen', () => {
  it('drops rows whose hash was already seen at lastTime', () => {
    const cursor: Cursor = { lastTime: 100, seenHashesAtLastTime: ['a'] };
    const out = filterUnseen([row('a', 100), row('b', 100), row('c', 200)], cursor);
    expect(out.map((r) => r.hash)).toEqual(['b', 'c']);
  });

  it('keeps everything when the seen set is empty', () => {
    const cursor: Cursor = { lastTime: 100, seenHashesAtLastTime: [] };
    expect(filterUnseen([row('a', 100)], cursor)).toHaveLength(1);
  });

  it('dedupes case-insensitively (a re-delivered boundary hash in a different case)', () => {
    const cursor: Cursor = { lastTime: 100, seenHashesAtLastTime: ['0xAbC'] };
    const out = filterUnseen([row('0xabc', 100), row('0xdef', 100)], cursor);
    expect(out.map((r) => r.hash)).toEqual(['0xdef']); // 0xAbC ≡ 0xabc → dropped
  });
});

describe('advanceCursor', () => {
  it("advances to a newer max time and resets seen to that time's hashes", () => {
    const prev: Cursor = { lastTime: 100, seenHashesAtLastTime: ['a'] };
    const next = advanceCursor(prev, [row('b', 100), row('c', 200), row('d', 200)]);
    expect(next).toEqual({ lastTime: 200, seenHashesAtLastTime: ['c', 'd'] });
  });

  it('unions seen hashes when no newer timestamp appeared (tail)', () => {
    const prev: Cursor = { lastTime: 100, seenHashesAtLastTime: ['a'] };
    const next = advanceCursor(prev, [row('a', 100), row('b', 100)]);
    expect(next.lastTime).toBe(100);
    expect([...next.seenHashesAtLastTime].sort()).toEqual(['a', 'b']);
  });

  it('returns the cursor unchanged for an empty page', () => {
    const prev: Cursor = { lastTime: 100, seenHashesAtLastTime: ['a'] };
    expect(advanceCursor(prev, [])).toEqual(prev);
  });

  it('handles a single max-time row', () => {
    const prev: Cursor = { lastTime: 0, seenHashesAtLastTime: [] };
    expect(advanceCursor(prev, [row('x', 50)])).toEqual({
      lastTime: 50,
      seenHashesAtLastTime: ['x'],
    });
  });

  it('stores seen hashes lowercased (consistent with the DB representation)', () => {
    const prev: Cursor = { lastTime: 0, seenHashesAtLastTime: [] };
    expect(advanceCursor(prev, [row('0xABC', 50)])).toEqual({
      lastTime: 50,
      seenHashesAtLastTime: ['0xabc'],
    });
  });
});
