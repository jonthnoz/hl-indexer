import type { Cursor, LedgerRow } from './types.js';

/** Fresh cursor for a wallet's first run, starting at `fromTime` (ms). */
export function initialCursor(fromTime: number): Cursor {
  return { lastTime: fromTime, seenHashesAtLastTime: [] };
}

/**
 * Drop rows already processed at the boundary timestamp. The HL `info` API is
 * paged by an inclusive `startTime`, so the rows at exactly `lastTime` are
 * re-delivered on each page; we skip the ones we've already seen.
 */
export function filterUnseen(rows: LedgerRow[], cursor: Cursor): LedgerRow[] {
  if (cursor.seenHashesAtLastTime.length === 0) return rows;
  const seen = new Set(cursor.seenHashesAtLastTime.map((h) => h.toLowerCase()));
  return rows.filter((r) => !(r.time === cursor.lastTime && seen.has(r.hash.toLowerCase())));
}

/**
 * Advance the cursor after a page has been persisted. Given the full page as
 * returned by the API (ascending by time, inclusive of `startTime`):
 *  - empty page → unchanged.
 *  - a newer max time → move to it and reset the seen set to that time's hashes.
 *  - no newer time (tail) → keep `lastTime`, union the newly-seen hashes at it.
 *
 * No loss and no reprocessing: the next fetch starts inclusively at `lastTime`
 * and `filterUnseen` removes the re-delivered boundary rows.
 */
export function advanceCursor(prev: Cursor, page: LedgerRow[]): Cursor {
  if (page.length === 0) return prev;
  const maxTime = page.reduce((m, r) => (r.time > m ? r.time : m), prev.lastTime);
  const hashesAt = (t: number) => page.filter((r) => r.time === t).map((r) => r.hash.toLowerCase());

  if (maxTime > prev.lastTime) {
    return { lastTime: maxTime, seenHashesAtLastTime: hashesAt(maxTime) };
  }
  const union = new Set([...prev.seenHashesAtLastTime, ...hashesAt(prev.lastTime)]);
  return { lastTime: prev.lastTime, seenHashesAtLastTime: [...union] };
}
