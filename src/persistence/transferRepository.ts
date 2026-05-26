import { TransferModel } from './models/transfer.model.js';
import type { EvmHashSource, TransferStatus } from '../domain/types.js';

/** Fields known at ingestion time, before EVM resolution. */
export interface NewTransferInput {
  hlTxHash: string;
  wallet: string;
  sender: string;
  receiver: string;
  hlDestination: string;
  hlToken: string;
  hlTokenIndex: number | null;
  evmContract: string | null;
  isNative: boolean;
  amount: string;
  amountWei: string;
  usdcValue: string | null;
  fee: string;
  nativeTokenFee: string;
  hlTime: Date;
}

/** Fields set when the EVM side is resolved. */
export interface MatchedInput {
  evmTxHash: string;
  evmOfficialTxHash: string | null;
  evmHashSource: EvmHashSource;
  evmBlockNumber: number;
  evmBlockTime: Date | null;
  ambiguousMatch: boolean;
}

/** Plain shape returned by reads. */
export interface TransferRecord extends NewTransferInput {
  evmTxHash: string | null;
  evmOfficialTxHash: string | null;
  evmHashSource: EvmHashSource | null;
  status: TransferStatus;
  evmBlockNumber: number | null;
  evmBlockTime: Date | null;
  ambiguousMatch: boolean;
  resolveAttempts: number;
  matchedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Insert a new transfer as `pending`, idempotently. Uses `$setOnInsert` so a
 * re-ingested row (e.g. after a restart) is a no-op and never reverts an
 * already-resolved record back to pending.
 */
export async function upsertPending(input: NewTransferInput): Promise<void> {
  const hlTxHash = input.hlTxHash.toLowerCase();
  await TransferModel.updateOne(
    { hlTxHash },
    {
      $setOnInsert: {
        ...input,
        hlTxHash,
        wallet: input.wallet.toLowerCase(),
        status: 'pending',
        ambiguousMatch: false,
        resolveAttempts: 0,
      },
    },
    { upsert: true },
  );
}

/** Pending records, oldest `hlTime` first (the resolution queue). */
export async function findPending(limit = 100): Promise<TransferRecord[]> {
  return TransferModel.find({ status: 'pending' })
    .sort({ hlTime: 1 })
    .limit(limit)
    .lean<TransferRecord[]>();
}

/** Mark a record matched and record its resolved EVM side. */
export async function markMatched(hlTxHash: string, m: MatchedInput): Promise<void> {
  await TransferModel.updateOne(
    { hlTxHash: hlTxHash.toLowerCase() },
    {
      $set: {
        ...m,
        evmTxHash: m.evmTxHash.toLowerCase(),
        evmOfficialTxHash: m.evmOfficialTxHash?.toLowerCase() ?? null,
        status: 'matched',
        matchedAt: new Date(),
      },
    },
  );
}

/** Mark a record unresolved (retry budget exhausted). */
export async function markUnresolved(hlTxHash: string): Promise<void> {
  await TransferModel.updateOne(
    { hlTxHash: hlTxHash.toLowerCase() },
    { $set: { status: 'unresolved' } },
  );
}

/** Increment and return the new resolve-attempt count. */
export async function incrementResolveAttempt(hlTxHash: string): Promise<number> {
  const doc = await TransferModel.findOneAndUpdate(
    { hlTxHash: hlTxHash.toLowerCase() },
    { $inc: { resolveAttempts: 1 } },
    { returnDocument: 'after' },
  ).lean<TransferRecord | null>();
  return doc?.resolveAttempts ?? 0;
}

/** Transfers for a wallet, newest first, paginated. */
export async function findByWallet(
  wallet: string,
  opts: { limit?: number; skip?: number } = {},
): Promise<TransferRecord[]> {
  return TransferModel.find({ wallet: wallet.toLowerCase() })
    .sort({ hlTime: -1 })
    .skip(opts.skip ?? 0)
    .limit(opts.limit ?? 50)
    .select('-_id -__v') // don't leak Mongo internals to API clients
    .lean<TransferRecord[]>();
}

/** Look up a transfer by either its HL hash or its (canonical) EVM hash. */
export async function findByAnyHash(hash: string): Promise<TransferRecord | null> {
  const h = hash.toLowerCase(); // hashes are stored lowercase; normalize the query (covers REST + internal callers)
  return TransferModel.findOne({
    $or: [{ hlTxHash: h }, { evmTxHash: h }],
  })
    .select('-_id -__v')
    .lean<TransferRecord | null>();
}

/** The subset of `hashes` already recorded as a matched record's `evmTxHash`
 * (prevents a system tx from being assigned to two transfers across cycles). */
export async function findUsedEvmHashes(hashes: string[]): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const lowered = hashes.map((h) => h.toLowerCase());
  const docs = await TransferModel.find({ evmTxHash: { $in: lowered } }, { evmTxHash: 1 }).lean<
    { evmTxHash: string | null }[]
  >();
  return new Set(docs.map((d) => d.evmTxHash).filter((h): h is string => h !== null));
}
