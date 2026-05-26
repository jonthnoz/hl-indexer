// Mongo connection lifecycle + additive index creation at boot.

import mongoose from "mongoose";

import { ALL_MODELS } from "./models.js";

export async function connectMongo(uri: string): Promise<void> {
  await mongoose.connect(uri);
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}

/**
 * Create any missing index (additive only — never drops or rebuilds).
 * Destructive index changes are handled out-of-band, not at boot.
 */
export async function createIndexes(): Promise<void> {
  for (const model of ALL_MODELS) {
    await model.createIndexes();
  }
}
