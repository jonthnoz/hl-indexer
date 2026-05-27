import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { TransferStatus, UnclassifiedReason } from "../../src/domain/types.js";
import { connectMongo, createIndexes, disconnectMongo } from "../../src/repositories/mongo.js";
import { TransferModel, WorkerHealthModel } from "../../src/repositories/models.js";
import { advanceCursor, readCursor } from "../../src/repositories/cursor.js";
import {
  bumpEnrichment,
  bumpHashVerify,
  bumpPrimary,
  bumpTokenRefresh,
  readWorkerHealth,
  resetHashVerifyEpisode,
} from "../../src/repositories/workerHealth.js";
import {
  countByStatus,
  findClaimedHashes,
  findCollisionPeers,
  findSweepablePending,
  findTransferByHash,
  findUnknownSystemAddressRows,
  incEnrichAttempts,
  promoteToPending,
  setEnrichFailed,
  updateStatusMatched,
  upsertPending,
  upsertUnclassified,
} from "../../src/repositories/transfers.js";

let mongod: MongoMemoryServer;

const TS = new Date("2026-05-22T10:00:00Z");
const WALLET = "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01";
const SYS = "0x2000000000000000000000000000000000000001";

function pending(block: number, txIndex: number, over: Partial<Parameters<typeof upsertPending>[0]> = {}) {
  return {
    evmTxHash: `0xhash${block}_${txIndex}`,
    evmTxHashOfficial: `0xofficial${block}_${txIndex}`,
    evmBlockNumber: block,
    evmTransactionIndex: txIndex,
    evmTimestamp: TS,
    receiverWallet: WALLET,
    amountWei: 1000n,
    amountFormatted: "0.000001",
    tokenName: "PURR",
    tokenSystemAddress: SYS,
    tokenEvmContract: "0x9b498c3c8a0b8cd8ba1d9851d40d186f1872b44e",
    tokenContractMismatch: false,
    ...over,
  };
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await connectMongo(mongod.getUri());
  await createIndexes();
}, 120_000);

afterAll(async () => {
  await disconnectMongo();
  await mongod.stop();
});

afterEach(async () => {
  await TransferModel.deleteMany({});
  await WorkerHealthModel.deleteMany({});
  await mongoose.connection.collection("cursor").deleteMany({});
});

describe("indices", () => {
  it("creates the expected transfer indices, including the no-blocking-SORT compounds", async () => {
    const indexes = await TransferModel.collection.indexes();
    const keys = indexes.map((i) => JSON.stringify(i.key));
    expect(keys).toContain(JSON.stringify({ receiverWallet: 1, evmBlockNumber: -1, evmTransactionIndex: -1 }));
    expect(keys).toContain(JSON.stringify({ senderWallet: 1, evmBlockNumber: -1, evmTransactionIndex: -1 }));
    expect(keys).toContain(JSON.stringify({ evmBlockNumber: 1, evmTransactionIndex: 1 }));
    expect(keys).toContain(JSON.stringify({ hlTxHash: 1 }));
    expect(keys).toContain(JSON.stringify({ status: 1, updatedAt: 1 }));
    // The two compounds whose whole purpose is to keep a hot query's SORT
    // index-served — assert their existence so a dropped decorator fails loudly.
    expect(keys).toContain(JSON.stringify({ status: 1, unclassifiedReason: 1, evmBlockNumber: 1, evmTransactionIndex: 1 }));
    expect(keys).toContain(
      JSON.stringify({ receiverWallet: 1, tokenSystemAddress: 1, amountWei: 1, status: 1, evmBlockNumber: 1, evmTransactionIndex: 1, evmTimestamp: 1 }),
    );
  });

  it("makes (evmBlockNumber, evmTransactionIndex) unique", async () => {
    const idx = (await TransferModel.collection.indexes()).find(
      (i) => JSON.stringify(i.key) === JSON.stringify({ evmBlockNumber: 1, evmTransactionIndex: 1 }),
    );
    expect(idx?.unique).toBe(true);
  });

  it("makes hlTxHash partial-unique", async () => {
    const idx = (await TransferModel.collection.indexes()).find(
      (i) => JSON.stringify(i.key) === JSON.stringify({ hlTxHash: 1 }),
    );
    expect(idx?.unique).toBe(true);
    expect(idx?.partialFilterExpression).toBeDefined();
  });
});

describe("upsertPending idempotency", () => {
  it("ignores a second upsert at the same (block, txIndex)", async () => {
    await upsertPending(pending(1000, 0));
    // Second upsert with a *different* payload at the same key must be a no-op.
    await upsertPending(pending(1000, 0, { evmTxHash: "0xDIFFERENT", amountWei: 9999n }));
    const docs = await TransferModel.find({ evmBlockNumber: 1000, evmTransactionIndex: 0 }).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0]?.evmTxHash).toBe("0xhash1000_0");
    expect(docs[0]?.amountWei).toBe("1000");
  });

  it("does not clobber an enriched row on replay", async () => {
    await upsertPending(pending(1000, 0));
    const row = await TransferModel.findOne({ evmBlockNumber: 1000, evmTransactionIndex: 0 }).lean();
    await updateStatusMatched(row!._id, {
      hlTxHash: "0xhlmatch",
      hlTimestamp: TS,
      senderWallet: WALLET,
    });
    // Replay the same block — the matched row must survive.
    await upsertPending(pending(1000, 0));
    const after = await TransferModel.findOne({ evmBlockNumber: 1000, evmTransactionIndex: 0 }).lean();
    expect(after?.status).toBe(TransferStatus.Matched);
    expect(after?.hlTxHash).toBe("0xhlmatch");
  });

  it("leaves updatedAt unchanged on a no-op replay, advances it on a real attempt", async () => {
    await upsertPending(pending(1000, 0));
    const first = await TransferModel.findOne({ evmBlockNumber: 1000, evmTransactionIndex: 0 }).lean();
    expect(first!.updatedAt.getTime()).toBe(first!.createdAt.getTime()); // fresh: updatedAt == createdAt
    await new Promise((r) => setTimeout(r, 10));
    await upsertPending(pending(1000, 0)); // replay
    const afterReplay = await TransferModel.findOne({ evmBlockNumber: 1000, evmTransactionIndex: 0 }).lean();
    expect(afterReplay!.updatedAt.getTime()).toBe(first!.updatedAt.getTime()); // no-op: unchanged
    await new Promise((r) => setTimeout(r, 10));
    await incEnrichAttempts(first!._id, "no candidates"); // genuine attempt bumps updatedAt
    const afterAttempt = await TransferModel.findOne({ evmBlockNumber: 1000, evmTransactionIndex: 0 }).lean();
    expect(afterAttempt!.updatedAt.getTime()).toBeGreaterThan(first!.updatedAt.getTime());
  });
});

describe("updateStatusMatched clears stale enrich error", () => {
  it("unsets lastEnrichError on match, preserves enrichAttempts", async () => {
    await upsertPending(pending(1000, 0));
    const row = await TransferModel.findOne({}).lean();
    await incEnrichAttempts(row!._id, "no candidates matched (window: 120s)");
    await updateStatusMatched(row!._id, { hlTxHash: "0xok", hlTimestamp: TS, senderWallet: WALLET });
    const after = await TransferModel.findOne({ _id: row!._id }).lean();
    expect(after?.status).toBe(TransferStatus.Matched);
    expect(after?.lastEnrichError).toBeUndefined();
    expect(after?.enrichAttempts).toBe(1);
    expect(
      await TransferModel.countDocuments({
        status: TransferStatus.Matched,
        lastEnrichError: { $exists: true },
      }),
    ).toBe(0);
  });
});

describe("findSweepablePending", () => {
  // `olderThan` is the retry-backoff cutoff the sweeper passes; AFTER is within
  // the window (too recent to retry), BEFORE is past it. timestamps:false
  // bypasses the auto-bump so updatedAt is controllable.
  const CUTOFF = new Date("2026-05-22T10:00:00Z");
  const AFTER = new Date("2026-05-22T10:00:30Z");
  const BEFORE = new Date("2026-05-22T09:59:00Z");
  const setRow = (block: number, set: Record<string, unknown>) =>
    TransferModel.updateOne({ evmBlockNumber: block }, { $set: set }, { timestamps: false });

  it("makes a first attempt (enrichAttempts 0) eligible immediately, ignoring the retry window", async () => {
    await upsertPending(pending(1000, 0));
    await setRow(1000, { updatedAt: AFTER }); // fresh — newer than the cutoff
    expect(await findSweepablePending(CUTOFF, 10)).toHaveLength(1);
  });

  it("holds a retry (enrichAttempts > 0) until its backoff window elapses", async () => {
    await upsertPending(pending(1001, 0));
    await setRow(1001, { enrichAttempts: 1, updatedAt: AFTER }); // just-failed first attempt
    expect(await findSweepablePending(CUTOFF, 10)).toHaveLength(0); // still within backoff
    await setRow(1001, { updatedAt: BEFORE }); // aged past the window
    expect(await findSweepablePending(CUTOFF, 10)).toHaveLength(1);
  });

  it("caps results at `limit`, oldest-updated first", async () => {
    for (const b of [1000, 1001, 1002]) await upsertPending(pending(b, 0));
    await setRow(1002, { enrichAttempts: 1, updatedAt: new Date("2026-05-22T09:00:00Z") }); // oldest
    await setRow(1000, { enrichAttempts: 1, updatedAt: new Date("2026-05-22T09:30:00Z") });
    await setRow(1001, { enrichAttempts: 1, updatedAt: new Date("2026-05-22T09:45:00Z") }); // newest
    const ids = await findSweepablePending(CUTOFF, 2);
    expect(ids).toHaveLength(2);
    const rows = await TransferModel.find({ _id: { $in: ids } }).lean();
    expect(rows.map((r) => r.evmBlockNumber).sort((a, b) => a - b)).toEqual([1000, 1002]); // 2 oldest-updated
  });
});

describe("hash normalization on match", () => {
  it("lowercases hlTxHash + senderWallet so lowercased lookup/dedup align", async () => {
    await upsertPending(pending(1000, 0));
    const row = await TransferModel.findOne({}).lean();
    await updateStatusMatched(row!._id, {
      hlTxHash: "0xABCDEF0123456789",
      hlTimestamp: TS,
      senderWallet: "0xAbCdEf0000000000000000000000000000000001",
    });
    const stored = await TransferModel.findOne({ _id: row!._id }).lean();
    expect(stored?.hlTxHash).toBe("0xabcdef0123456789");
    expect(stored?.senderWallet).toBe("0xabcdef0000000000000000000000000000000001");
    // findTransferByHash lowercases its input, so a mixed-case query still resolves.
    expect(await findTransferByHash("0xABCDEF0123456789")).not.toBeNull();
    // Candidates are lowercased at HL ingress; the lowercased stored hash matches.
    expect([...(await findClaimedHashes(["0xabcdef0123456789"]))]).toEqual(["0xabcdef0123456789"]);
  });
});

describe("partial-unique hlTxHash", () => {
  it("rejects a second matched row claiming the same HL hash", async () => {
    await upsertPending(pending(1000, 0));
    await upsertPending(pending(1001, 0));
    const [a, b] = await TransferModel.find({}).sort({ evmBlockNumber: 1 }).lean();
    await updateStatusMatched(a!._id, { hlTxHash: "0xclaim", hlTimestamp: TS, senderWallet: WALLET });
    await expect(
      updateStatusMatched(b!._id, { hlTxHash: "0xclaim", hlTimestamp: TS, senderWallet: WALLET }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("allows many rows with no hlTxHash (partial filter excludes them)", async () => {
    await upsertPending(pending(1000, 0));
    await upsertPending(pending(1001, 0));
    await upsertPending(pending(1002, 0));
    expect(await countByStatus(TransferStatus.PendingHl)).toBe(3);
  });
});

describe("findCollisionPeers", () => {
  it("returns pending_hl and enrich_failed in (block, txIndex) order, excludes matched", async () => {
    await upsertPending(pending(1002, 0));
    await upsertPending(pending(1000, 0));
    await upsertPending(pending(1001, 0));
    const rows = await TransferModel.find({}).sort({ evmBlockNumber: 1 }).lean();
    await updateStatusMatched(rows[0]!._id, { hlTxHash: "0xm", hlTimestamp: TS, senderWallet: WALLET });
    await setEnrichFailed(rows[1]!._id, "budget exhausted");

    const peers = await findCollisionPeers({
      receiverWallet: WALLET,
      tokenSystemAddress: SYS,
      amountWei: 1000n,
      startTime: new Date(TS.getTime() - 120_000),
      endTime: TS,
    });
    // block 1000 is matched (excluded); 1001 (enrich_failed) and 1002 (pending) remain, in order.
    expect(peers.map((p) => p.evmBlockNumber)).toEqual([1001, 1002]);
  });
});

describe("findClaimedHashes", () => {
  it("returns only hashes held by matched rows", async () => {
    await upsertPending(pending(1000, 0));
    const row = await TransferModel.findOne({}).lean();
    await updateStatusMatched(row!._id, { hlTxHash: "0xheld", hlTimestamp: TS, senderWallet: WALLET });
    const claimed = await findClaimedHashes(["0xheld", "0xnotheld"]);
    expect([...claimed]).toEqual(["0xheld"]);
  });

  it("returns empty for an empty query", async () => {
    expect((await findClaimedHashes([])).size).toBe(0);
  });
});

describe("unclassified recovery", () => {
  it("findUnknownSystemAddressRows filters by reason", async () => {
    await upsertUnclassified({
      evmTxHash: "0xa",
      evmTxHashOfficial: "0xoa",
      evmBlockNumber: 1000,
      evmTransactionIndex: 0,
      evmTimestamp: TS,
      reason: UnclassifiedReason.UnknownSystemAddress,
      tokenSystemAddress: SYS,
      rawInput: "0xdeadbeef",
    });
    await upsertUnclassified({
      evmTxHash: "0xb",
      evmTxHashOfficial: "0xob",
      evmBlockNumber: 1001,
      evmTransactionIndex: 0,
      evmTimestamp: TS,
      reason: UnclassifiedReason.UnknownSelector,
      tokenSystemAddress: SYS,
      rawInput: "0xfeedface",
    });
    const rows = await findUnknownSystemAddressRows(1000);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.evmBlockNumber).toBe(1000);
    // rawInput-only row: no decoded fields — can't be promoted to pending_hl by address resolution alone.
    expect(rows[0]?.rawInput).toBe("0xdeadbeef");
    expect(rows[0]?.receiverWallet).toBeUndefined();
    expect(rows[0]?.amountWei).toBeUndefined();
  });

  it("findUnknownSystemAddressRows returns decoded payload for ERC20-shaped rows", async () => {
    await upsertUnclassified({
      evmTxHash: "0xc",
      evmTxHashOfficial: "0xoc",
      evmBlockNumber: 1002,
      evmTransactionIndex: 0,
      evmTimestamp: TS,
      reason: UnclassifiedReason.UnknownSystemAddress,
      tokenSystemAddress: SYS,
      receiverWallet: WALLET,
      amountWei: 1000n,
      tokenEvmContract: "0x9b498c3c8a0b8cd8ba1d9851d40d186f1872b44e",
    });
    const rows = await findUnknownSystemAddressRows(1000);
    const row = rows[0];
    expect(row?.receiverWallet).toBe(WALLET);
    expect(row?.amountWei).toBe("1000"); // string, not bigint — the caller parses
    expect(row?.tokenEvmContract).toBe("0x9b498c3c8a0b8cd8ba1d9851d40d186f1872b44e");
    expect(row?.rawInput).toBeUndefined();
  });

  it("findUnknownSystemAddressRows caps the batch at limit, oldest first", async () => {
    for (let i = 0; i < 3; i += 1) {
      await upsertUnclassified({
        evmTxHash: `0xlim${i}`,
        evmTxHashOfficial: `0xolim${i}`,
        evmBlockNumber: 2000 + i,
        evmTransactionIndex: 0,
        evmTimestamp: TS,
        reason: UnclassifiedReason.UnknownSystemAddress,
        tokenSystemAddress: SYS,
        rawInput: "0xdeadbeef",
      });
    }
    const rows = await findUnknownSystemAddressRows(2);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.evmBlockNumber)).toEqual([2000, 2001]); // oldest (block,txIndex) first
  });

  it("promoteToPending flips status atomically and is a no-op on the second call", async () => {
    await upsertUnclassified({
      evmTxHash: "0xa",
      evmTxHashOfficial: "0xoa",
      evmBlockNumber: 1000,
      evmTransactionIndex: 0,
      evmTimestamp: TS,
      reason: UnclassifiedReason.UnknownSystemAddress,
      tokenSystemAddress: SYS,
      receiverWallet: WALLET,
      amountWei: 1000n,
    });
    const row = await TransferModel.findOne({}).lean();
    const fields = {
      receiverWallet: WALLET,
      amountWei: 1000n,
      amountFormatted: "0.000001",
      tokenName: "PURR",
      tokenEvmContract: "0x9b498c3c8a0b8cd8ba1d9851d40d186f1872b44e",
      tokenContractMismatch: false,
    };
    expect(await promoteToPending(row!._id, fields)).toBe(true);
    expect(await promoteToPending(row!._id, fields)).toBe(false); // already promoted

    const after = await TransferModel.findOne({ _id: row!._id }).lean();
    expect(after?.status).toBe(TransferStatus.PendingHl);
    expect(after?.tokenName).toBe("PURR");
    expect(after?.unclassifiedReason).toBeUndefined();
    expect(after?.rawInput).toBeUndefined();
  });
});

describe("cursor", () => {
  it("returns null before init, then the advanced value", async () => {
    expect(await readCursor()).toBeNull();
    await advanceCursor(35_000_000);
    expect(await readCursor()).toBe(35_000_000);
    await advanceCursor(35_000_001);
    expect(await readCursor()).toBe(35_000_001);
  });
});

describe("workerHealth", () => {
  it("reconciles four concurrent loop writers into one doc", async () => {
    const now = new Date();
    await Promise.all([
      bumpPrimary({ heartbeatAt: now, primaryRpcOk: true, chainHeadBlockNumber: 100, chainHeadCheckedAt: now }),
      bumpEnrichment({ heartbeatAt: now, enrichmentQueueDepth: 3, oldestQueuedAgeMs: 1500 }),
      bumpHashVerify({
        lastAttemptAt: now,
        lastVerifyAt: now,
        lastOutcome: "ok",
        okCount: 5,
        mismatchCount: 0,
        lagCount: 1,
        rpcErrorCount: 0,
        consecutiveMismatches: 0,
        active: false,
        escalated: false,
        firstMismatchAt: null,
      }),
      bumpTokenRefresh({ heartbeatAt: now, tokenMapRefreshedAt: now }),
    ]);

    const snap = await readWorkerHealth();
    expect(snap?.primaryHeartbeatAt).toBeInstanceOf(Date);
    expect(snap?.chainHeadBlockNumber).toBe(100);
    expect(snap?.enrichmentQueueDepth).toBe(3);
    expect(snap?.oldestQueuedAgeMs).toBe(1500);
    expect(snap?.primaryRpcOk).toBe(true);
    expect(snap?.hashVerifyOkCount).toBe(5);
    expect(snap?.lastHashVerifyOutcome).toBe("ok");
    expect(snap?.tokenMapRefreshedAt).toBeInstanceOf(Date);
  });

  it("stores oldestQueuedAgeMs = null when the queue is empty", async () => {
    await bumpEnrichment({ heartbeatAt: new Date(), enrichmentQueueDepth: 0, oldestQueuedAgeMs: null });
    const snap = await readWorkerHealth();
    expect(snap?.enrichmentQueueDepth).toBe(0);
    expect(snap?.oldestQueuedAgeMs).toBeNull();
  });

  it("resetHashVerifyEpisode zeroes process-lifetime state at boot, preserving only lastMismatch*", async () => {
    const now = new Date();
    await bumpHashVerify({
      lastAttemptAt: now,
      lastVerifyAt: now,
      lastOutcome: "mismatch",
      okCount: 2,
      mismatchCount: 3,
      lagCount: 0,
      rpcErrorCount: 0,
      consecutiveMismatches: 3,
      active: true,
      escalated: true,
      firstMismatchAt: now,
      lastMismatchAt: now,
      lastMismatchBlock: 42,
      lastMismatchReasons: ["hash:idx0"],
    });

    await resetHashVerifyEpisode();

    const snap = await readWorkerHealth();
    // Active episode cleared.
    expect(snap?.hashVerifyActive).toBe(false);
    expect(snap?.hashVerifyEscalated).toBe(false);
    expect(snap?.firstMismatchAt).toBeNull();
    expect(snap?.hashVerifyConsecutiveMismatches).toBe(0);
    // Process-lifetime counts/outcome/stamps reset (so no stale-high counts or
    // null-outcome-beside-stale-timestamp skew after restart).
    expect(snap?.hashVerifyMismatchCount).toBe(0);
    expect(snap?.hashVerifyOkCount).toBe(0);
    expect(snap?.lastHashVerifyOutcome).toBeNull();
    expect(snap?.lastHashVerifyAttemptAt).toBeUndefined();
    expect(snap?.lastHashVerifyAt).toBeUndefined();
    // Only the forensic record survives restart.
    expect(snap?.lastMismatchBlock).toBe(42);
    expect(snap?.lastMismatchReasons).toEqual(["hash:idx0"]);
  });

  it("returns null before the worker first writes", async () => {
    expect(await readWorkerHealth()).toBeNull();
  });
});
