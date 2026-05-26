import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { TokenLookup } from "../../src/domain/classifier.js";
import { TransferStatus, UnclassifiedReason, type TokenMeta } from "../../src/domain/types.js";
import { connectMongo, createIndexes, disconnectMongo } from "../../src/repositories/mongo.js";
import { TransferModel } from "../../src/repositories/models.js";
import { upsertUnclassified } from "../../src/repositories/transfers.js";
import { recoverUnknownSystemAddresses } from "../../src/services/recovery.js";
import { deriveSystemAddress } from "../../src/domain/systemAddress.js";

let mongod: MongoMemoryServer;

const TS = new Date("2026-05-22T10:00:00Z");
const WALLET = "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01";
const CONTRACT = "0x9b498c3c8a0b8cd8ba1d9851d40d186f1872b44e";
const SYS_A = deriveSystemAddress(1);
const SYS_B = deriveSystemAddress(2);

const silentLog = { info: () => {}, warn: () => {}, error: () => {} };

function lookup(metas: ReadonlyArray<TokenMeta>): TokenLookup {
  const m = new Map(metas.map((t) => [t.systemAddress.toLowerCase(), t] as const));
  return { get: (a) => m.get(a.toLowerCase()), has: (a) => m.has(a.toLowerCase()) };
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
});

function unclassified(over: Partial<Parameters<typeof upsertUnclassified>[0]> & { block: number }) {
  const { block, ...rest } = over;
  return {
    evmTxHash: `0xhash${block}`,
    evmTxHashOfficial: `0xofficial${block}`,
    evmBlockNumber: block,
    evmTransactionIndex: 0,
    evmTimestamp: TS,
    reason: UnclassifiedReason.UnknownSystemAddress,
    tokenSystemAddress: SYS_A,
    ...rest,
  };
}

describe("recoverUnknownSystemAddresses", () => {
  it("promotes a decoded row whose address now resolves", async () => {
    await upsertUnclassified(
      unclassified({ block: 1000, receiverWallet: WALLET, amountWei: 1000n, tokenEvmContract: CONTRACT }),
    );
    const tokens = lookup([
      { index: 1, name: "PURR", systemAddress: SYS_A, evmContract: CONTRACT, evmDecimals: 6 },
    ]);

    const stats = await recoverUnknownSystemAddresses(tokens, silentLog);
    expect(stats).toEqual({ promoted: 1, reclassified: 0 });

    const row = await TransferModel.findOne({ evmBlockNumber: 1000 }).lean();
    expect(row?.status).toBe(TransferStatus.PendingHl);
    expect(row?.tokenName).toBe("PURR");
    expect(row?.amountFormatted).toBe("0.001"); // 1000 wei at 6 decimals
    expect(row?.tokenContractMismatch).toBe(false);
    expect(row?.unclassifiedReason).toBeUndefined();
  });

  it("flags tokenContractMismatch when the observed contract differs from the resolved link", async () => {
    await upsertUnclassified(
      unclassified({ block: 1000, receiverWallet: WALLET, amountWei: 1000n, tokenEvmContract: "0x1111111111111111111111111111111111111111" }),
    );
    const tokens = lookup([
      { index: 1, name: "PURR", systemAddress: SYS_A, evmContract: CONTRACT, evmDecimals: 6 },
    ]);
    await recoverUnknownSystemAddresses(tokens, silentLog);
    const row = await TransferModel.findOne({ evmBlockNumber: 1000 }).lean();
    expect(row?.status).toBe(TransferStatus.PendingHl);
    expect(row?.tokenContractMismatch).toBe(true);
  });

  it("reclassifies a rawInput-only row to unknown_selector once its address resolves", async () => {
    await upsertUnclassified(unclassified({ block: 1000, rawInput: "0xdeadbeef" }));
    const tokens = lookup([
      { index: 1, name: "PURR", systemAddress: SYS_A, evmContract: CONTRACT, evmDecimals: 6 },
    ]);
    const stats = await recoverUnknownSystemAddresses(tokens, silentLog);
    expect(stats).toEqual({ promoted: 0, reclassified: 1 });
    const row = await TransferModel.findOne({ evmBlockNumber: 1000 }).lean();
    expect(row?.status).toBe(TransferStatus.Unclassified);
    expect(row?.unclassifiedReason).toBe(UnclassifiedReason.UnknownSelector);
  });

  it("leaves a row whose address is still unknown", async () => {
    await upsertUnclassified(
      unclassified({ block: 1000, tokenSystemAddress: SYS_B, receiverWallet: WALLET, amountWei: 1000n, tokenEvmContract: CONTRACT }),
    );
    const tokens = lookup([
      { index: 1, name: "PURR", systemAddress: SYS_A, evmContract: CONTRACT, evmDecimals: 6 },
    ]); // resolves SYS_A, not SYS_B
    const stats = await recoverUnknownSystemAddresses(tokens, silentLog);
    expect(stats).toEqual({ promoted: 0, reclassified: 0 });
    const row = await TransferModel.findOne({ evmBlockNumber: 1000 }).lean();
    expect(row?.status).toBe(TransferStatus.Unclassified);
    expect(row?.unclassifiedReason).toBe(UnclassifiedReason.UnknownSystemAddress);
  });
});
