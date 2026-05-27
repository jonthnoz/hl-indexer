// Typed access to the `transfers` collection. The only module that touches
// the Transfer model directly.

import type { QueryFilter, Types } from "mongoose";

import type { TransferStatus, UnclassifiedReason } from "../domain/types.js";
import { TransferStatus as Status, UnclassifiedReason as Reason } from "../domain/types.js";
import { TransferModel, type Transfer } from "./models.js";

/** EVM-side metadata common to every persisted row. */
interface EvmIdentity {
  evmTxHash: string;
  evmTxHashOfficial: string;
  evmBlockNumber: number;
  evmTransactionIndex: number;
  evmTimestamp: Date;
}

export interface PendingUpsert extends EvmIdentity {
  receiverWallet: string;
  amountWei: bigint;
  amountFormatted: string;
  tokenName: string;
  tokenSystemAddress: string;
  tokenEvmContract: string | null;
  tokenContractMismatch: boolean;
}

export interface UnclassifiedUpsert extends EvmIdentity {
  reason: UnclassifiedReason;
  tokenSystemAddress: string;
  receiverWallet?: string;
  amountWei?: bigint;
  tokenEvmContract?: string | null;
  rawInput?: string;
}

/** Fields the classifier resolves when an `unknown_system_address` row finally maps. */
export interface PromotionFields {
  receiverWallet: string;
  amountWei: bigint;
  amountFormatted: string;
  tokenName: string;
  tokenEvmContract: string | null;
  tokenContractMismatch: boolean;
}

export interface PeerRow {
  _id: Types.ObjectId;
  evmBlockNumber: number;
  evmTransactionIndex: number;
}

const ACTIVE_PEER_STATUSES = [Status.PendingHl, Status.EnrichFailed];

/**
 * Insert a freshly-classified bridge as `pending_hl`. Idempotent on
 * `(evmBlockNumber, evmTransactionIndex)` via `$setOnInsert` — replaying a
 * block never clobbers a row that's since been enriched.
 */
export async function upsertPending(input: PendingUpsert): Promise<void> {
  const now = new Date();
  await TransferModel.updateOne(
    { evmBlockNumber: input.evmBlockNumber, evmTransactionIndex: input.evmTransactionIndex },
    {
      $setOnInsert: {
        evmTxHash: input.evmTxHash,
        evmTxHashOfficial: input.evmTxHashOfficial,
        evmTimestamp: input.evmTimestamp,
        receiverWallet: input.receiverWallet,
        amountWei: input.amountWei.toString(),
        amountFormatted: input.amountFormatted,
        tokenName: input.tokenName,
        tokenSystemAddress: input.tokenSystemAddress,
        tokenEvmContract: input.tokenEvmContract,
        tokenContractMismatch: input.tokenContractMismatch,
        status: Status.PendingHl,
        enrichAttempts: 0,
        createdAt: now,
        updatedAt: now,
      },
    },
    // timestamps:false so a replay onto an existing row is a true no-op —
    // we stamp createdAt/updatedAt ourselves only on insert. The sweeper's
    // retry clock depends on updatedAt not drifting on replays.
    { upsert: true, timestamps: false },
  );
}

/** Insert a detected-but-unclassified row. Idempotent like `upsertPending`. */
export async function upsertUnclassified(input: UnclassifiedUpsert): Promise<void> {
  const now = new Date();
  await TransferModel.updateOne(
    { evmBlockNumber: input.evmBlockNumber, evmTransactionIndex: input.evmTransactionIndex },
    {
      $setOnInsert: {
        evmTxHash: input.evmTxHash,
        evmTxHashOfficial: input.evmTxHashOfficial,
        evmTimestamp: input.evmTimestamp,
        tokenSystemAddress: input.tokenSystemAddress,
        status: Status.Unclassified,
        unclassifiedReason: input.reason,
        enrichAttempts: 0,
        createdAt: now,
        updatedAt: now,
        ...(input.receiverWallet !== undefined && { receiverWallet: input.receiverWallet }),
        ...(input.amountWei !== undefined && { amountWei: input.amountWei.toString() }),
        ...(input.tokenEvmContract !== undefined && { tokenEvmContract: input.tokenEvmContract }),
        ...(input.rawInput !== undefined && { rawInput: input.rawInput }),
      },
    },
    { upsert: true, timestamps: false },
  );
}

/**
 * Collision-group peers for the enricher: same `(receiverWallet,
 * tokenSystemAddress, amountWei)` inside the lookback window, in
 * `(block, txIndex)` ASC order. Includes `enrich_failed` rows — they
 * hold their chronological slot.
 */
export async function findCollisionPeers(query: {
  receiverWallet: string;
  tokenSystemAddress: string;
  amountWei: bigint;
  startTime: Date;
  endTime: Date;
}): Promise<PeerRow[]> {
  const rows = await TransferModel.find(
    {
      receiverWallet: query.receiverWallet,
      tokenSystemAddress: query.tokenSystemAddress,
      amountWei: query.amountWei.toString(),
      status: { $in: ACTIVE_PEER_STATUSES },
      evmTimestamp: { $gte: query.startTime, $lte: query.endTime },
    },
    { evmBlockNumber: 1, evmTransactionIndex: 1 },
  )
    .sort({ evmBlockNumber: 1, evmTransactionIndex: 1 })
    .lean()
    .exec();
  return rows.map((r) => ({
    _id: r._id,
    evmBlockNumber: r.evmBlockNumber,
    evmTransactionIndex: r.evmTransactionIndex,
  }));
}

/** HL hashes already claimed by matched rows, for candidate exclusion. */
export async function findClaimedHashes(hashes: readonly string[]): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const rows = await TransferModel.find(
    { hlTxHash: { $in: hashes }, status: Status.Matched },
    { hlTxHash: 1 },
  )
    .lean()
    .exec();
  return new Set(rows.map((r) => r.hlTxHash).filter((h): h is string => typeof h === "string"));
}

/**
 * `unknown_system_address` row with enough persisted payload for the
 * token-refresh recovery sweep to act. Rows decoded from an ERC20
 * `transfer` carry `receiverWallet` + `amountWei` (promotable to
 * `pending_hl` once the address resolves); rows with only `rawInput`
 * can't be promoted by address resolution alone (selector still unknown).
 * `amountWei` is the persisted string — callers parse to bigint.
 */
export interface UnknownSystemAddressRow extends PeerRow {
  tokenSystemAddress: string;
  receiverWallet?: string;
  amountWei?: string;
  tokenEvmContract?: string | null;
  rawInput?: string;
}

/**
 * `unknown_system_address` rows awaiting reclassification, oldest first,
 * capped at `limit`. Bounded so the chain-wide backlog (which can sit behind
 * the permanently-accumulating `unknown_selector` population) can't load an
 * unbounded full-document list; recovery re-runs each refresh, so the next
 * batch follows. Served by the `{status, unclassifiedReason, block, txIndex}`
 * partial index (sort is index-ordered, no blocking SORT).
 */
export async function findUnknownSystemAddressRows(limit: number): Promise<UnknownSystemAddressRow[]> {
  const rows = await TransferModel.find({
    status: Status.Unclassified,
    unclassifiedReason: Reason.UnknownSystemAddress,
  })
    .sort({ evmBlockNumber: 1, evmTransactionIndex: 1 })
    .limit(limit)
    .lean()
    .exec();
  return rows.map((r) => ({
    _id: r._id,
    evmBlockNumber: r.evmBlockNumber,
    evmTransactionIndex: r.evmTransactionIndex,
    tokenSystemAddress: r.tokenSystemAddress,
    ...(r.receiverWallet !== undefined && { receiverWallet: r.receiverWallet }),
    ...(r.amountWei !== undefined && { amountWei: r.amountWei }),
    ...(r.tokenEvmContract !== undefined && { tokenEvmContract: r.tokenEvmContract }),
    ...(r.rawInput !== undefined && { rawInput: r.rawInput }),
  }));
}

/**
 * Promote a reclassified `unknown_system_address` row to `pending_hl`.
 * The status guard makes concurrent promotions a no-op (returns false).
 */
export async function promoteToPending(
  id: Types.ObjectId,
  fields: PromotionFields,
): Promise<boolean> {
  const res = await TransferModel.updateOne(
    { _id: id, status: Status.Unclassified, unclassifiedReason: Reason.UnknownSystemAddress },
    {
      $set: {
        status: Status.PendingHl,
        receiverWallet: fields.receiverWallet,
        amountWei: fields.amountWei.toString(),
        amountFormatted: fields.amountFormatted,
        tokenName: fields.tokenName,
        tokenEvmContract: fields.tokenEvmContract,
        tokenContractMismatch: fields.tokenContractMismatch,
        enrichAttempts: 0,
      },
      $unset: { unclassifiedReason: "", rawInput: "" },
    },
  );
  return res.modifiedCount === 1;
}

/**
 * Reclassify an `unknown_system_address` row to `unknown_selector` once its
 * system address resolves but the row carries no decoded transfer (the input
 * selector isn't `transfer()`). Terminal — no auto-retry. No-op if the row
 * already moved on.
 */
export async function reclassifyToUnknownSelector(id: Types.ObjectId): Promise<boolean> {
  const res = await TransferModel.updateOne(
    { _id: id, status: Status.Unclassified, unclassifiedReason: Reason.UnknownSystemAddress },
    { $set: { unclassifiedReason: Reason.UnknownSelector } },
  );
  return res.modifiedCount === 1;
}

/** Finalise a successful match. May throw E11000 on the partial-unique hlTxHash index. */
export async function updateStatusMatched(
  id: Types.ObjectId,
  match: { hlTxHash: string; hlTimestamp: Date; senderWallet: string },
): Promise<void> {
  await TransferModel.updateOne(
    { _id: id },
    {
      $set: {
        status: Status.Matched,
        hlTxHash: match.hlTxHash.toLowerCase(),
        hlTimestamp: match.hlTimestamp,
        senderWallet: match.senderWallet.toLowerCase(),
      },
      // Clear the stale error; keep enrichAttempts as a diagnostic.
      $unset: { lastEnrichError: "" },
    },
  );
}

/** Record a failed enrichment attempt (no-match, partial, transient). */
export async function incEnrichAttempts(id: Types.ObjectId, lastEnrichError: string): Promise<void> {
  await TransferModel.updateOne(
    { _id: id },
    { $inc: { enrichAttempts: 1 }, $set: { lastEnrichError } },
  );
}

/** Terminal transition after the retry budget is exhausted. Counts this final attempt. */
export async function setEnrichFailed(id: Types.ObjectId, lastEnrichError: string): Promise<void> {
  await TransferModel.updateOne(
    { _id: id },
    { $inc: { enrichAttempts: 1 }, $set: { status: Status.EnrichFailed, lastEnrichError } },
  );
}

/**
 * `pending_hl` rows eligible for an enrichment attempt: a first attempt
 * (`enrichAttempts === 0`) is eligible immediately; a retry only once its
 * backoff window (`olderThan`) has elapsed. Oldest-updated first, capped at
 * `limit`. Bounded so a large backlog can't load an unbounded id list; the
 * sweep re-runs each interval, so the next batch follows.
 */
export async function findSweepablePending(olderThan: Date, limit: number): Promise<Types.ObjectId[]> {
  const rows = await TransferModel.find(
    { status: Status.PendingHl, $or: [{ enrichAttempts: 0 }, { updatedAt: { $lt: olderThan } }] },
    { _id: 1 },
  )
    .sort({ updatedAt: 1 })
    .limit(limit)
    .lean()
    .exec();
  return rows.map((r) => r._id);
}

export interface EnrichmentTarget {
  _id: Types.ObjectId;
  status: TransferStatus;
  enrichAttempts: number;
  evmBlockNumber: number;
  evmTransactionIndex: number;
  evmTimestamp: Date;
  evmTxHash: string;
  receiverWallet?: string;
  tokenSystemAddress: string;
  tokenName?: string;
  amountWei?: string;
}

/** Load the fields the enricher needs for one event. */
export async function getEnrichmentTarget(id: Types.ObjectId): Promise<EnrichmentTarget | null> {
  const r = await TransferModel.findById(id).lean().exec();
  if (r === null) return null;
  return {
    _id: r._id,
    status: r.status,
    enrichAttempts: r.enrichAttempts,
    evmBlockNumber: r.evmBlockNumber,
    evmTransactionIndex: r.evmTransactionIndex,
    evmTimestamp: r.evmTimestamp,
    evmTxHash: r.evmTxHash,
    tokenSystemAddress: r.tokenSystemAddress,
    ...(r.receiverWallet !== undefined && { receiverWallet: r.receiverWallet }),
    ...(r.tokenName !== undefined && { tokenName: r.tokenName }),
    ...(r.amountWei !== undefined && { amountWei: r.amountWei }),
  };
}

export async function countByStatus(status: TransferStatus): Promise<number> {
  return TransferModel.countDocuments({ status }).exec();
}

// ---- API read queries ----

/** Public transfer projection for the REST API (internal bookkeeping omitted). */
export interface TransferView {
  evmTxHash: string;
  evmTxHashOfficial: string | null;
  evmBlockNumber: number;
  evmTransactionIndex: number;
  evmTimestamp: Date;
  senderWallet: string | null;
  receiverWallet: string | null;
  tokenName: string | null;
  tokenSystemAddress: string;
  amountWei: string | null;
  amountFormatted: string | null;
  hlTxHash: string | null;
  hlTimestamp: Date | null;
  status: TransferStatus;
}

function toView(r: Transfer): TransferView {
  return {
    evmTxHash: r.evmTxHash,
    evmTxHashOfficial: r.evmTxHashOfficial ?? null,
    evmBlockNumber: r.evmBlockNumber,
    evmTransactionIndex: r.evmTransactionIndex,
    evmTimestamp: r.evmTimestamp,
    senderWallet: r.senderWallet ?? null,
    receiverWallet: r.receiverWallet ?? null,
    tokenName: r.tokenName ?? null,
    tokenSystemAddress: r.tokenSystemAddress,
    amountWei: r.amountWei ?? null,
    amountFormatted: r.amountFormatted ?? null,
    hlTxHash: r.hlTxHash ?? null,
    hlTimestamp: r.hlTimestamp ?? null,
    status: r.status,
  };
}

/**
 * Transfers where the wallet is sender or receiver, newest first, tuple-paginated.
 * `before` is the previous page's smallest (block, txIndex); the query returns
 * strictly-older tuples (block < b, or same block with a smaller txIndex), so
 * the boundary row and everything newer are excluded.
 */
export async function findTransfersByUser(q: {
  address: string;
  limit: number;
  before?: { block: number; txIndex: number };
}): Promise<TransferView[]> {
  const clauses: QueryFilter<Transfer>[] = [{ $or: [{ senderWallet: q.address }, { receiverWallet: q.address }] }];
  if (q.before) {
    clauses.push({
      $or: [
        { evmBlockNumber: { $lt: q.before.block } },
        { evmBlockNumber: q.before.block, evmTransactionIndex: { $lt: q.before.txIndex } },
      ],
    });
  }
  const rows = await TransferModel.find(clauses.length === 1 ? clauses[0]! : { $and: clauses })
    .sort({ evmBlockNumber: -1, evmTransactionIndex: -1 })
    .limit(q.limit)
    .lean()
    .exec();
  return rows.map(toView);
}

/** Resolve a row by HL hash or either EVM-convention hash. Null if none match. */
export async function findTransferByHash(hash: string): Promise<TransferView | null> {
  const h = hash.toLowerCase();
  const row = await TransferModel.findOne({ $or: [{ hlTxHash: h }, { evmTxHash: h }, { evmTxHashOfficial: h }] })
    .lean()
    .exec();
  return row ? toView(row) : null;
}

/** Count of transfers touching a wallet (sender or receiver) — watchlist demo aid. */
export async function countTransfersForUser(user: string): Promise<number> {
  return TransferModel.countDocuments({ $or: [{ senderWallet: user }, { receiverWallet: user }] }).exec();
}
