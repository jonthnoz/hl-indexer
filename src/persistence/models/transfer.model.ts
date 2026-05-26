import 'reflect-metadata';
import { getModelForClass, index, modelOptions, prop } from '@typegoose/typegoose';
import type { EvmHashSource, TransferStatus } from '../../domain/types.js';

/**
 * One indexed HyperCore→HyperEVM `sendAsset` (spot→spot) transfer.
 *
 * Every `@prop` declares an explicit `type` so the schema is correct even under
 * transpilers that don't emit decorator metadata (e.g. esbuild used by vitest).
 */
@modelOptions({
  schemaOptions: { collection: 'transfers', timestamps: true },
})
@index({ wallet: 1, hlTime: 1 })
// One bridge ↔ one system tx: no two records may share a non-null evmTxHash. The
// partial filter excludes the many null (pending) records, and this single index
// also serves evmTxHash lookups (findByAnyHash / findUsedEvmHashes).
@index(
  { evmTxHash: 1 },
  { unique: true, partialFilterExpression: { evmTxHash: { $type: 'string' } } },
)
@index({ status: 1 })
export class Transfer {
  /** Hyperliquid ledger tx hash — the idempotency key. */
  @prop({ type: String, required: true, unique: true })
  public hlTxHash!: string;

  /** Canonical (nanoreth-convention) EVM hash — the only addressable one. */
  @prop({ type: String, default: null })
  public evmTxHash!: string | null;

  /** Official-convention hash (audit-only); present only via the system_txs method. */
  @prop({ type: String, default: null })
  public evmOfficialTxHash!: string | null;

  /** Which resolution method produced the hashes. */
  @prop({ type: String, enum: ['system_txs', 'block_scan'], default: null })
  public evmHashSource!: EvmHashSource | null;

  @prop({
    type: String,
    required: true,
    enum: ['pending', 'matched', 'unresolved'],
    default: 'pending',
  })
  public status!: TransferStatus;

  /** Indexed wallet (lowercased). */
  @prop({ type: String, required: true })
  public wallet!: string;

  @prop({ type: String, required: true })
  public sender!: string;

  @prop({ type: String, required: true })
  public receiver!: string;

  /** Token system address the send targeted. */
  @prop({ type: String, required: true })
  public hlDestination!: string;

  @prop({ type: String, required: true })
  public hlToken!: string;

  @prop({ type: Number, default: null })
  public hlTokenIndex!: number | null;

  /** Linked ERC20 address; null for native HYPE. */
  @prop({ type: String, default: null })
  public evmContract!: string | null;

  @prop({ type: Boolean, required: true })
  public isNative!: boolean;

  /** Human-readable amount as reported by the ledger. */
  @prop({ type: String, required: true })
  public amount!: string;

  /** Amount normalized to EVM wei (BigInt serialized as a decimal string). */
  @prop({ type: String, required: true })
  public amountWei!: string;

  @prop({ type: String, default: null })
  public usdcValue!: string | null;

  @prop({ type: String, required: true, default: '0' })
  public fee!: string;

  @prop({ type: String, required: true, default: '0' })
  public nativeTokenFee!: string;

  @prop({ type: Date, required: true })
  public hlTime!: Date;

  @prop({ type: Number, default: null })
  public evmBlockNumber!: number | null;

  @prop({ type: Date, default: null })
  public evmBlockTime!: Date | null;

  /** True when matched among >1 indistinguishable candidate (deterministic, not causal). */
  @prop({ type: Boolean, required: true, default: false })
  public ambiguousMatch!: boolean;

  @prop({ type: Number, required: true, default: 0 })
  public resolveAttempts!: number;

  @prop({ type: Date, default: null })
  public matchedAt!: Date | null;
}

export const TransferModel = getModelForClass(Transfer);
