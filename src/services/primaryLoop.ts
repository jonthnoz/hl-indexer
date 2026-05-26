// Primary loop: tail the archive, classify system txs, persist pending_hl /
// unclassified rows, advance the cursor after each block persists. No Mongo
// transaction — idempotent upserts on (block, txIndex) make a crash between
// persist and cursor-advance safe to replay.

import type { ArchiveClient, RawBlock } from "../clients/archiveClient.js";
import {
  BACKFILL_BATCH_SIZE,
  BACKFILL_BATCH_THRESHOLD_BLOCKS,
  CHAIN_ID,
  DEFAULT_BACKFILL_BLOCKS,
  FORCED_REFRESH_COOLDOWN_MS,
} from "../config/constants.js";
import { classify, detectSystemTx, recomputeOfficialHash } from "../domain/classifier.js";
import type { TokenLookup } from "../domain/classifier.js";
import { formatWei } from "../domain/decimals.js";
import type { RawEvmTx } from "../domain/types.js";
import { logger, type Logger } from "../logger.js";
import type { PendingUpsert, UnclassifiedUpsert } from "../repositories/transfers.js";

export interface PrimaryTokenMap extends TokenLookup {
  knownSystemAddresses(): ReadonlySet<string>;
  refresh(): Promise<boolean>;
}

export interface PrimaryLoopDeps {
  archive: Pick<ArchiveClient, "getBlockNumber" | "getBlockByNumber" | "getBlocksByNumber">;
  tokens: PrimaryTokenMap;
  readCursor: () => Promise<number | null>;
  advanceCursor: (block: number) => Promise<void>;
  upsertPending: (input: PendingUpsert) => Promise<void>;
  upsertUnclassified: (input: UnclassifiedUpsert) => Promise<void>;
  bumpPrimary: (fields: {
    heartbeatAt: Date;
    primaryRpcOk: boolean;
    chainHeadBlockNumber?: number;
    chainHeadCheckedAt?: Date;
  }) => Promise<void>;
  /** Optional, observability-only hash-verification spot-check. Fed detected
   * blocks (fire-and-forget); never affects ingestion. */
  verifier?: { maybeSample(block: number, txs: RawEvmTx[], lag: number): void };
  startBlock?: number;
  chainId?: number;
  log?: Logger;
  now?: () => number;
}

export class PrimaryLoop {
  private lastForcedRefreshAt = Number.NEGATIVE_INFINITY;
  private readonly chainId: number;
  private readonly log: Logger;
  private readonly now: () => number;

  constructor(private readonly deps: PrimaryLoopDeps) {
    this.chainId = deps.chainId ?? CHAIN_ID;
    this.log = deps.log ?? logger;
    this.now = deps.now ?? Date.now;
  }

  /** One iteration. Throws on RPC/Mongo failure — the loop runner flushes health + backs off. */
  async tick(): Promise<void> {
    const head = await this.deps.archive.getBlockNumber();
    const checkedAt = new Date();

    const cursor = await this.deps.readCursor();
    const next = cursor === null ? Math.max(0, head - DEFAULT_BACKFILL_BLOCKS) : cursor + 1;
    const startBlock = cursor === null && this.deps.startBlock !== undefined ? this.deps.startBlock : next;

    if (startBlock > head) {
      // Caught up — nothing new. Still publish head + liveness.
      await this.deps.bumpPrimary({ heartbeatAt: new Date(), primaryRpcOk: true, chainHeadBlockNumber: head, chainHeadCheckedAt: checkedAt });
      return;
    }

    const lag = head - startBlock;
    if (lag >= BACKFILL_BATCH_THRESHOLD_BLOCKS) {
      const to = Math.min(startBlock + BACKFILL_BATCH_SIZE - 1, head);
      await this.processBatch(startBlock, to, head);
    } else {
      await this.processBlock(startBlock, head);
    }

    await this.deps.bumpPrimary({ heartbeatAt: new Date(), primaryRpcOk: true, chainHeadBlockNumber: head, chainHeadCheckedAt: checkedAt });
  }

  private async processBlock(block: number, head: number): Promise<void> {
    const raw = await this.deps.archive.getBlockByNumber(block, true);
    await this.processBlockTxs(raw, head);
    await this.deps.advanceCursor(block);
  }

  /**
   * Batch-fetch [from..to] in one round-trip, then process + advance the
   * cursor block-by-block in order. A block that failed in the batch falls
   * back to an individual fetch; if that still throws, the exception
   * propagates with the cursor left at the last good block — the next tick
   * retries from there.
   */
  private async processBatch(from: number, to: number, head: number): Promise<void> {
    const blocks = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const settled = await this.deps.archive.getBlocksByNumber(blocks);
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i] as number;
      const result = settled[i] as PromiseSettledResult<RawBlock>;
      const raw = result.status === "fulfilled" ? result.value : await this.deps.archive.getBlockByNumber(block, true);
      await this.processBlockTxs(raw, head);
      await this.deps.advanceCursor(block);
    }
  }

  private async processBlockTxs(raw: RawBlock, head: number): Promise<void> {
    const blockNumber = Number(BigInt(raw.number));
    const timestamp = new Date(Number(BigInt(raw.timestamp)) * 1000);

    const known = this.deps.tokens.knownSystemAddresses();
    const systemTxs: RawEvmTx[] = [];
    let hasStructuralUnknown = false;
    for (const tx of raw.transactions) {
      const kind = detectSystemTx(tx, known);
      if (kind === "ignore") continue;
      systemTxs.push(tx);
      if (kind === "structural_unknown") hasStructuralUnknown = true;
    }

    // Hand detected blocks to the verification spot-check (fire-and-forget;
    // it self-gates to near-head live blocks and never blocks ingestion).
    // Guarded so a misbehaving/injected verifier that throws synchronously
    // can't abort ingestion — verification is strictly best-effort.
    if (systemTxs.length > 0 && this.deps.verifier !== undefined) {
      try {
        this.deps.verifier.maybeSample(blockNumber, systemTxs, head - blockNumber);
      } catch (err) {
        this.log.warn("verifier.maybeSample threw; ignoring (verification is best-effort)", {
          evmBlockNumber: blockNumber,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // A structurally-valid unknown system address may be a freshly-linked
    // token. Force one spotMeta refresh (cooldown-gated) before classifying,
    // so its first bridge resolves without waiting for the hourly sweep.
    if (hasStructuralUnknown && this.now() - this.lastForcedRefreshAt >= FORCED_REFRESH_COOLDOWN_MS) {
      this.lastForcedRefreshAt = this.now();
      await this.deps.tokens.refresh();
    }

    for (const tx of systemTxs) {
      await this.classifyAndPersist(tx, blockNumber, timestamp);
    }
  }

  private async classifyAndPersist(tx: RawEvmTx, evmBlockNumber: number, evmTimestamp: Date): Promise<void> {
    const result = classify(tx, this.deps.tokens);
    const common = {
      evmTxHash: tx.hash.toLowerCase(),
      evmTxHashOfficial: recomputeOfficialHash(tx, this.chainId),
      evmBlockNumber,
      evmTransactionIndex: Number(BigInt(tx.transactionIndex)),
      evmTimestamp,
    };

    if (result.kind === "pending_hl") {
      if (result.tokenContractMismatch) {
        this.log.warn("token_contract_mismatch — spotMeta link drift?", {
          evmTxHash: common.evmTxHash,
          tokenName: result.tokenName,
          tokenSystemAddress: result.tokenSystemAddress,
          observedContract: result.tokenEvmContract,
        });
      }
      await this.deps.upsertPending({
        ...common,
        receiverWallet: result.receiverWallet,
        amountWei: result.amountWei,
        amountFormatted: formatWei(result.amountWei, result.evmDecimals),
        tokenName: result.tokenName,
        tokenSystemAddress: result.tokenSystemAddress,
        tokenEvmContract: result.tokenEvmContract,
        tokenContractMismatch: result.tokenContractMismatch,
      });
      return;
    }

    await this.deps.upsertUnclassified({
      ...common,
      reason: result.reason,
      tokenSystemAddress: result.tokenSystemAddress,
      ...(result.receiverWallet !== undefined && { receiverWallet: result.receiverWallet }),
      ...(result.amountWei !== undefined && { amountWei: result.amountWei }),
      ...(result.tokenEvmContract !== undefined && { tokenEvmContract: result.tokenEvmContract }),
      ...(result.rawInput !== undefined && { rawInput: result.rawInput }),
    });
  }
}
