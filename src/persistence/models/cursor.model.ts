import 'reflect-metadata';
import { getModelForClass, modelOptions, prop } from '@typegoose/typegoose';

/**
 * Per-wallet ingestion cursor. `_id` is the lowercased wallet address.
 * `seenHashesAtLastTime` holds the hashes already processed at exactly
 * `lastTime`, so the inclusive re-fetch of the boundary timestamp dedupes
 * without reprocessing.
 */
@modelOptions({
  schemaOptions: {
    collection: 'cursors',
    timestamps: { createdAt: false, updatedAt: true },
    _id: false,
  },
})
export class WalletCursor {
  @prop({ type: String, required: true })
  public _id!: string;

  @prop({ type: Number, required: true })
  public lastTime!: number;

  @prop({ type: [String], required: true, default: [] })
  public seenHashesAtLastTime!: string[];
}

export const CursorModel = getModelForClass(WalletCursor);
