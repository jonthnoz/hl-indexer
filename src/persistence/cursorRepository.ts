import { CursorModel } from './models/cursor.model.js';
import type { Cursor } from '../domain/types.js';

/** Load a wallet's cursor, or null if it has never been indexed. */
export async function getCursor(wallet: string): Promise<Cursor | null> {
  const doc = await CursorModel.findById(wallet.toLowerCase()).lean<{
    lastTime: number;
    seenHashesAtLastTime: string[];
  } | null>();
  if (!doc) return null;
  return { lastTime: doc.lastTime, seenHashesAtLastTime: doc.seenHashesAtLastTime };
}

/** Lightweight health read: the last event time + last successful poll (`updatedAt`).
 * Separate from `getCursor` so the domain `Cursor` stays pure and existing reads are untouched. */
export async function getCursorMeta(
  wallet: string,
): Promise<{ lastTime: number; updatedAt: Date } | null> {
  const doc = await CursorModel.findById(wallet.toLowerCase()).lean<{
    lastTime: number;
    updatedAt?: Date;
  } | null>();
  if (!doc || !doc.updatedAt) return null;
  return { lastTime: doc.lastTime, updatedAt: doc.updatedAt };
}

/** Upsert a wallet's cursor. */
export async function saveCursor(wallet: string, cursor: Cursor): Promise<void> {
  await CursorModel.updateOne(
    { _id: wallet.toLowerCase() },
    { $set: { lastTime: cursor.lastTime, seenHashesAtLastTime: cursor.seenHashesAtLastTime } },
    { upsert: true },
  );
}
