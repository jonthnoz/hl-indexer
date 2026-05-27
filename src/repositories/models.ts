// Typegoose models. Explicit `type:` on every @prop so schema construction
// doesn't depend on emitDecoratorMetadata (esbuild/tsx/vitest don't emit it).

import "reflect-metadata";
import { PropType, getModelForClass, index, modelOptions, prop } from "@typegoose/typegoose";

import { TransferStatus, UnclassifiedReason } from "../domain/types.js";

@index({ receiverWallet: 1, evmBlockNumber: -1, evmTransactionIndex: -1 })
@index({ senderWallet: 1, evmBlockNumber: -1, evmTransactionIndex: -1 })
@index({ evmBlockNumber: 1, evmTransactionIndex: 1 }, { unique: true })
@index(
  { hlTxHash: 1 },
  { unique: true, partialFilterExpression: { hlTxHash: { $type: "string" } } },
)
// Sweep eligibility (findSweepablePending): status + the retry branch's
// `updatedAt` range + oldest-first sort, index-served. First attempts match on
// `enrichAttempts: 0` (a small, fresh set) and skip the retry-delay gate.
@index({ status: 1, updatedAt: 1 })
// Recovery sweep (findUnknownSystemAddressRows): equality on status+reason then
// the (block,txIndex) sort — partial so it indexes only the small unclassified
// slice, not the matched-dominated collection, and skips the sort over the
// permanently-accumulating unknown_selector rows.
@index(
  { status: 1, unclassifiedReason: 1, evmBlockNumber: 1, evmTransactionIndex: 1 },
  { partialFilterExpression: { status: TransferStatus.Unclassified } },
)
// Collision-peer lookup (findCollisionPeers): receiver+token+amount equality,
// then status ($in active set), then the (block,txIndex) sort + evmTimestamp
// range — keeps the sort index-served on a hot receiver wallet.
@index({
  receiverWallet: 1,
  tokenSystemAddress: 1,
  amountWei: 1,
  status: 1,
  evmBlockNumber: 1,
  evmTransactionIndex: 1,
  evmTimestamp: 1,
})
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
  tokenRefreshHeartbeatAt?: Date;

  @prop({ type: Number, default: 0 })
  enrichmentQueueDepth!: number;

  @prop({ type: Number })
  oldestQueuedAgeMs?: number;

  @prop({ type: Boolean, default: false })
  primaryRpcOk!: boolean;

  // Hash-verification spot-check. The counts + last-sample stamps + outcome are
  // process-lifetime (reset on restart; survive reconcile). Only lastMismatch*
  // is durable across restart (the forensic record). The active-episode group
  // (hashVerifyActive/Escalated, firstMismatchAt, consecutiveMismatches) is the
  // current unreconciled mismatch, cleared on reconcile and at boot via
  // resetHashVerifyEpisode. The verifier has no loop, so there is no heartbeat —
  // only "last sampled / verified" stamps; none of these gate /healthz liveness.
  @prop({ type: Date })
  lastHashVerifyAttemptAt?: Date;

  @prop({ type: Date })
  lastHashVerifyAt?: Date;

  @prop({ type: String })
  lastHashVerifyOutcome?: "ok" | "mismatch" | "lag" | "rpc_error" | null;

  @prop({ type: Number, default: 0 })
  hashVerifyOkCount!: number;

  @prop({ type: Number, default: 0 })
  hashVerifyMismatchCount!: number;

  @prop({ type: Number, default: 0 })
  hashVerifyLagCount!: number;

  @prop({ type: Number, default: 0 })
  hashVerifyRpcErrorCount!: number;

  @prop({ type: Number, default: 0 })
  hashVerifyConsecutiveMismatches!: number;

  @prop({ type: Boolean, default: false })
  hashVerifyActive!: boolean;

  @prop({ type: Boolean, default: false })
  hashVerifyEscalated!: boolean;

  @prop({ type: Date })
  firstMismatchAt?: Date | null;

  @prop({ type: Date })
  lastMismatchAt?: Date;

  @prop({ type: Number })
  lastMismatchBlock?: number;

  // Explicit PropType.ARRAY: esbuild emits no decorator metadata, so typegoose
  // can't infer the array dimension from the field type alone.
  @prop({ type: () => String }, PropType.ARRAY)
  lastMismatchReasons?: string[];

  @prop({ type: Date })
  tokenMapRefreshedAt?: Date;
}

export const TransferModel = getModelForClass(Transfer);
export const CursorModel = getModelForClass(Cursor);
export const WorkerHealthModel = getModelForClass(WorkerHealth);

/** Every model whose indices are created at boot. */
export const ALL_MODELS = [TransferModel, CursorModel, WorkerHealthModel] as const;
