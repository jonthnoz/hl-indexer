// Typed access to the single-document `cursor` collection.

import { CursorModel } from "./models.js";

const PRIMARY = "primary";

/** Last fully-processed block, or null if the cursor hasn't been initialised. */
export async function readCursor(): Promise<number | null> {
  const doc = await CursorModel.findOne({ name: PRIMARY }, { blockNumber: 1 }).lean().exec();
  return doc?.blockNumber ?? null;
}

/** Advance (or initialise) the cursor to `blockNumber`. Called only after persists succeed. */
export async function advanceCursor(blockNumber: number): Promise<void> {
  await CursorModel.updateOne(
    { name: PRIMARY },
    { $set: { blockNumber } },
    { upsert: true },
  );
}
