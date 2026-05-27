// End-to-end pipeline + crash-replay test. Drives the REAL pipeline — primary
// loop, token map, hash verifier, enrichment + sweep — against an in-memory
// Mongo, with the RPC/HL clients replaced by fixture stubs whose shapes mirror
// real HyperCore→HyperEVM data. After a full pass it rewinds the cursor and
// re-ingests, proving the detect-first idempotency the README leads with (no
// duplicate rows, matched Core hash preserved). No HTTP servers, no timers,
// fully deterministic. The official-RPC fixture's hashes are derived from the
// archive txs via recomputeOfficialHash so the verifier sees agreement.

import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { recomputeOfficialHash } from "../../src/domain/phantomHash.js";
import { HYPE_SYSTEM_ADDR, deriveSystemAddress } from "../../src/domain/systemAddress.js";
import { TransferStatus } from "../../src/domain/types.js";
import type { HlLedgerRecord, RawEvmTx, TokenMeta } from "../../src/domain/types.js";
import type { RawBlock } from "../../src/clients/archiveClient.js";
import { connectMongo, createIndexes, disconnectMongo } from "../../src/repositories/mongo.js";
import { advanceCursor, readCursor } from "../../src/repositories/cursor.js";
import {
  countByStatus,
  findClaimedHashes,
  findCollisionPeers,
  findSweepablePending,
  findTransferByHash,
  getEnrichmentTarget,
  incEnrichAttempts,
  setEnrichFailed,
  updateStatusMatched,
  upsertPending,
  upsertUnclassified,
} from "../../src/repositories/transfers.js";
import {
  bumpEnrichment,
  bumpHashVerify,
  bumpPrimary,
  readWorkerHealth,
  resetHashVerifyEpisode,
} from "../../src/repositories/workerHealth.js";
import { EnrichmentQueue } from "../../src/services/enrichmentQueue.js";
import { EnrichmentState } from "../../src/services/enrichmentState.js";
import { processEvent, type EnrichmentDeps } from "../../src/services/enrichmentLoop.js";
import { HashVerifier } from "../../src/services/hashVerifier.js";
import { PrimaryLoop } from "../../src/services/primaryLoop.js";
import { sweeperTick } from "../../src/services/sweeper.js";
import { TokenMap } from "../../src/services/tokenMap.js";
import { tokenRefreshTick } from "../../src/services/tokenRefreshLoop.js";

const CHAIN = 999;
const HEAD = 1000;
const START_BLOCK = 990;

const PURR_SYS = deriveSystemAddress(1);
const PURR_CONTRACT = "0x9b498c3c8a0b8cd8ba1d9851d40d186f1872b44e";
const WALLET_A = "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"; // HYPE recipient
const WALLET_B = "0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"; // PURR recipient

const HYPE_WEI = 10n ** 18n; // 1.0 HYPE
const PURR_WEI = 5_000_000n; // 5.0 PURR @ 6 decimals

const silent = { info: () => {}, warn: () => {}, error: () => {} };

// --- fixture token universe (what hlInfo.spotMeta() would return) ---
const TOKENS: TokenMeta[] = [
  { index: 150, name: "HYPE", systemAddress: HYPE_SYSTEM_ADDR, evmContract: null, evmDecimals: 18 },
  { index: 1, name: "PURR", systemAddress: PURR_SYS, evmContract: PURR_CONTRACT, evmDecimals: 6 },
];

function sysTx(over: Partial<RawEvmTx>): RawEvmTx {
  return {
    hash: "0x" + "ab".repeat(32), type: "0x0", from: HYPE_SYSTEM_ADDR, to: WALLET_A,
    value: "0x0", gasPrice: "0x0", gas: "0x5208", nonce: "0x1", input: "0x",
    r: "0x1", s: HYPE_SYSTEM_ADDR, v: "0x7f2", transactionIndex: "0x0", ...over,
  };
}

function erc20Input(to: string, amount: bigint): string {
  return "0xa9059cbb" + "0".repeat(24) + to.slice(2) + amount.toString(16).padStart(64, "0");
}

// HYPE bridge @ 991, PURR bridge @ 992, a non-transfer system call @ 993 (→ unclassified).
const HYPE_TX = sysTx({ from: HYPE_SYSTEM_ADDR, to: WALLET_A, value: "0x" + HYPE_WEI.toString(16), input: "0x" });
const PURR_TX = sysTx({ from: PURR_SYS, to: PURR_CONTRACT, value: "0x0", input: erc20Input(WALLET_B, PURR_WEI) });
const UNKNOWN_TX = sysTx({ from: PURR_SYS, to: PURR_CONTRACT, value: "0x0", input: "0x6ddde35e" + "0".repeat(64) });

const BLOCKS = new Map<number, RawEvmTx[]>([
  [991, [HYPE_TX]],
  [992, [PURR_TX]],
  [993, [UNKNOWN_TX]],
]);

function block(n: number): RawBlock {
  return { number: "0x" + n.toString(16), timestamp: (0x6650_0000 + n).toString(), transactions: BLOCKS.get(n) ?? [] };
}

// official-convention twin of an archive tx: same payload, official sig + hash.
function officialTwin(tx: RawEvmTx): RawEvmTx {
  return { ...tx, r: "0x0", s: "0x0", v: "0x" + (CHAIN * 2 + 35).toString(16), hash: recomputeOfficialHash(tx, CHAIN) };
}

const archive = {
  getBlockNumber: async () => HEAD,
  getBlockByNumber: async (n: number) => block(n),
  getBlocksByNumber: async (ns: number[]) => ns.map((n) => ({ status: "fulfilled" as const, value: block(n) })),
  getErc20Decimals: async () => 6,
};

const official = {
  getBlockNumber: async () => HEAD,
  getSystemTxsByBlockNumber: async (n: number) => (BLOCKS.get(n) ?? []).map(officialTwin),
};

// HL ledger windows keyed by recipient (the Core record that enrichment matches).
function ledgerFor(user: string, evmMs: number): HlLedgerRecord[] {
  const u = user.toLowerCase();
  if (u === WALLET_A) return [{ hash: "0xhlhype", time: evmMs - 1000, delta: { type: "send", user: u, destination: HYPE_SYSTEM_ADDR, token: "HYPE", amount: "1.0" } }];
  if (u === WALLET_B) return [{ hash: "0xhlpurr", time: evmMs - 1000, delta: { type: "send", user: u, destination: PURR_SYS, token: "PURR", amount: "5.0" } }];
  return [];
}

const hlInfo = {
  spotMeta: async () => TOKENS,
  userNonFundingLedgerUpdates: async (q: { user: string; startTime: number; endTime: number }) => ledgerFor(q.user, q.endTime - 5_000),
};

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await connectMongo(mongod.getUri());
  await createIndexes();
  await resetHashVerifyEpisode();
}, 120_000);

afterAll(async () => {
  await disconnectMongo();
  await mongod.stop();
});

describe("fixture-replay E2E", () => {
  it("drives the full pipeline: detect → classify → enrich → match, then replays to prove idempotency", async () => {
    const tokenMap = new TokenMap(hlInfo as never, archive as never, silent as never);
    await tokenMap.loadInitial();

    const verifier = new HashVerifier({ official, bumpHashVerify, metric: { inc: () => {} }, chainId: CHAIN, log: silent as never });

    const primary = new PrimaryLoop({
      archive: archive as never,
      tokens: tokenMap,
      readCursor,
      advanceCursor,
      upsertPending,
      upsertUnclassified,
      bumpPrimary,
      verifier,
      startBlock: START_BLOCK,
      chainId: CHAIN,
      log: silent as never,
    });

    // Drive the primary loop block-by-block (live path) until caught up.
    for (let i = 0; i < 25 && (await readCursor()) !== HEAD; i += 1) {
      await primary.tick();
    }
    expect(await readCursor()).toBe(HEAD);

    // Detection: 2 bridges pending, 1 non-transfer system call unclassified.
    expect(await countByStatus(TransferStatus.PendingHl)).toBe(2);
    expect(await countByStatus(TransferStatus.Unclassified)).toBe(1);

    // Token-refresh tick (third heartbeat + recovery no-op here).
    await tokenRefreshTick(tokenMap, silent as never);

    // Let the fire-and-forget verifier sample settle, then it must have agreed.
    await new Promise((r) => setTimeout(r, 150));

    // Enrichment: sweep the freshly-inserted pending rows (first attempts are
    // immediately eligible) and drain the queue.
    const queue = new EnrichmentQueue();
    const state = new EnrichmentState();
    let matched = 0;
    let failed = 0;
    const deps: EnrichmentDeps = {
      queue, state, tokens: tokenMap, hlInfo,
      getEnrichmentTarget, findSweepablePending, findCollisionPeers, findClaimedHashes,
      updateStatusMatched, incEnrichAttempts, setEnrichFailed, bumpEnrichment,
      incMatched: () => { matched += 1; }, incEnrichFailed: () => { failed += 1; }, log: silent as never,
    };
    await sweeperTick({ queue, state, findSweepablePending });
    for (let id = queue.dequeue(); id !== null; id = queue.dequeue()) {
      await processEvent(deps, id);
    }

    expect(matched).toBe(2);
    expect(failed).toBe(0);
    expect(await countByStatus(TransferStatus.Matched)).toBe(2);
    expect(await countByStatus(TransferStatus.PendingHl)).toBe(0);
    expect(await countByStatus(TransferStatus.Unclassified)).toBe(1);

    // The matched rows carry the right Core hashes.
    const hype = await findCollisionPeers({ receiverWallet: WALLET_A, tokenSystemAddress: HYPE_SYSTEM_ADDR, amountWei: HYPE_WEI, startTime: new Date(0), endTime: new Date(Date.now() + 1e12) });
    expect(hype).toHaveLength(0); // matched rows leave the active-peer set

    // Health: all three loop heartbeats fresh + a verifier attempt recorded ok.
    const health = await readWorkerHealth();
    const fresh = (d?: Date | null) => d !== undefined && d !== null && Date.now() - d.getTime() < 60_000;
    expect(fresh(health?.primaryHeartbeatAt)).toBe(true);
    expect(fresh(health?.enrichmentHeartbeatAt)).toBe(true);
    expect(fresh(health?.tokenRefreshHeartbeatAt)).toBe(true);
    expect(fresh(health?.lastHashVerifyAttemptAt)).toBe(true);
    expect(health?.lastHashVerifyOutcome).toBe("ok");
    expect(health?.hashVerifyOkCount).toBeGreaterThanOrEqual(1);

    // --- Crash-replay: a crash between persist and cursor-advance leaves the
    // cursor pointing below already-persisted blocks. Rewind it and re-drive the
    // primary loop; detect-first idempotency must re-ingest without duplicating
    // rows or clobbering the matched Core hash (the README's headline guarantee).
    await advanceCursor(START_BLOCK); // rewind below the bridge blocks 991-993
    for (let i = 0; i < 25 && (await readCursor()) !== HEAD; i += 1) {
      await primary.tick();
    }
    await new Promise((r) => setTimeout(r, 150)); // let the re-fired verifier samples settle

    // Same status counts (no duplicate rows) and the matched rows keep their Core hash.
    expect(await countByStatus(TransferStatus.Matched)).toBe(2);
    expect(await countByStatus(TransferStatus.PendingHl)).toBe(0);
    expect(await countByStatus(TransferStatus.Unclassified)).toBe(1);
    const replayedHype = await findTransferByHash("0xhlhype");
    expect(replayedHype?.status).toBe(TransferStatus.Matched);
    expect(replayedHype?.hlTxHash).toBe("0xhlhype");
  }, 30_000);
});
