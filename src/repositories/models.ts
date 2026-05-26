// Typegoose models. Explicit `type:` on every @prop so schema construction
// doesn't depend on emitDecoratorMetadata (esbuild/tsx/vitest don't emit it).

import "reflect-metadata";
import { getModelForClass, index, modelOptions, prop } from "@typegoose/typegoose";

import { TransferStatus, UnclassifiedReason } from "../domain/types.js";

@index({ receiverWallet: 1, evmBlockNumber: -1, evmTransactionIndex: -1 })
@index({ senderWallet: 1, evmBlockNumber: -1, evmTransactionIndex: -1 })
@index({ evmBlockNumber: 1, evmTransactionIndex: 1 }, { unique: true })
@index(
  { hlTxHash: 1 },
  { unique: true, partialFilterExpression: { hlTxHash: { $type: "string" } } },
)
@index({ status: 1, evmBlockNumber: 1, evmTransactionIndex: 1 })
@modelOptions({ schemaOptions: { collection: "transfers", timestamps: true } })
export class Transfer {
  @prop({ type: String, required: true, index: true })
  evmTxHash!: string;

  @prop({ type: String, index: true, sparse: true })
  evmTxHashOfficial?: string;

  @prop({ type: Number, required: true })
  evmBlockNumber!: number;

  @prop({ type: Number, required: true })
  evmTransactionIndex!: number;

  @prop({ type: Date, required: true })
  evmTimestamp!: Date;

  @prop({ type: String })
  senderWallet?: string;

  @prop({ type: String })
  receiverWallet?: string;

  @prop({ type: String })
  tokenName?: string;

  @prop({ type: String, required: true })
  tokenSystemAddress!: string;

  @prop({ type: String })
  tokenEvmContract?: string | null;

  @prop({ type: Boolean, index: true, sparse: true })
  tokenContractMismatch?: boolean;

  @prop({ type: String })
  amountWei?: string;

  @prop({ type: String })
  amountFormatted?: string;

  @prop({ type: String })
  rawInput?: string;

  @prop({ type: String })
  hlTxHash?: string;

  @prop({ type: Date })
  hlTimestamp?: Date;

  @prop({ type: String, enum: Object.values(TransferStatus), required: true, index: true })
  status!: TransferStatus;

  @prop({ type: String, enum: Object.values(UnclassifiedReason) })
  unclassifiedReason?: UnclassifiedReason;

  @prop({ type: Number, required: true, default: 0 })
  enrichAttempts!: number;

  @prop({ type: String })
  lastEnrichError?: string;

  // Managed by `timestamps: true`; declared so reads are typed and so the
  // idempotent upserts can stamp them explicitly on insert.
  @prop({ type: Date })
  createdAt!: Date;

  @prop({ type: Date })
  updatedAt!: Date;
}

@modelOptions({ schemaOptions: { collection: "cursor", timestamps: { updatedAt: true, createdAt: false } } })
export class Cursor {
  @prop({ type: String, required: true, unique: true })
  name!: string;

  @prop({ type: Number, required: true })
  blockNumber!: number;
}

@modelOptions({ schemaOptions: { collection: "workerHealth" } })
export class WorkerHealth {
  @prop({ type: String, required: true, unique: true })
  name!: string;

  @prop({ type: Date })
  primaryHeartbeatAt?: Date;

  @prop({ type: Number })
  chainHeadBlockNumber?: number;

  @prop({ type: Date })
  chainHeadCheckedAt?: Date;

  @prop({ type: Date })
  enrichmentHeartbeatAt?: Date;

  @prop({ type: Date })
  canaryHeartbeatAt?: Date;

  @prop({ type: Date })
  tokenRefreshHeartbeatAt?: Date;

  @prop({ type: Number, default: 0 })
  enrichmentQueueDepth!: number;

  @prop({ type: Number })
  oldestQueuedAgeMs?: number;

  @prop({ type: Boolean, default: false })
  archiveOk!: boolean;

  @prop({ type: Boolean, default: false })
  officialOk!: boolean;

  @prop({ type: String })
  lastCanaryStatus?: "ok" | "drift" | "unavailable" | "stale" | null;

  @prop({ type: Number, default: 0 })
  canaryOkCount!: number;

  @prop({ type: Number, default: 0 })
  canaryDriftCount!: number;

  @prop({ type: Number, default: 0 })
  canaryUnavailableCount!: number;

  @prop({ type: Date })
  tokenMapRefreshedAt?: Date;

  @prop({ type: Boolean, default: false })
  paused!: boolean;
}

export const TransferModel = getModelForClass(Transfer);
export const CursorModel = getModelForClass(Cursor);
export const WorkerHealthModel = getModelForClass(WorkerHealth);

/** Every model whose indices are created at boot. */
export const ALL_MODELS = [TransferModel, CursorModel, WorkerHealthModel] as const;
