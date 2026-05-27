import type { AddressInfo } from "node:net";

import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { TransferStatus } from "../../src/domain/types.js";
import { buildApp } from "../../src/api/app.js";
import { connectMongo, createIndexes, disconnectMongo } from "../../src/repositories/mongo.js";
import { CursorModel, TransferModel, WorkerHealthModel } from "../../src/repositories/models.js";
import { advanceCursor } from "../../src/repositories/cursor.js";
import { bumpEnrichment, bumpPrimary } from "../../src/repositories/workerHealth.js";

const USER = "0x30d83d444e230f652e2c62cb5697c8dad503987b";

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

interface TransfersResponse {
  transfers: { evmTransactionIndex: number }[];
  nextBefore: string | null;
}
interface ErrorResponse {
  error: { code: string; message: string };
}
interface HealthzResponse {
  headLag: number | null;
  stale?: boolean;
}
interface WatchlistResponse {
  watchlist: { address: string; count: number }[];
}

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await connectMongo(mongo.getUri());
  await createIndexes();
});

afterEach(async () => {
  await Promise.all([TransferModel.deleteMany({}), WorkerHealthModel.deleteMany({}), CursorModel.deleteMany({})]);
});

afterAll(async () => {
  await disconnectMongo();
  await mongo.stop();
});

async function seedTransfer(over: Partial<Record<string, unknown>>): Promise<void> {
  await TransferModel.create({
    evmTxHash: "0xtx",
    evmBlockNumber: 100,
    evmTransactionIndex: 0,
    evmTimestamp: new Date(),
    tokenSystemAddress: "0x2222222222222222222222222222222222222222",
    status: TransferStatus.Matched,
    enrichAttempts: 0,
    ...over,
  });
}

async function withApp(watchlist: string[], fn: (base: string) => Promise<void>): Promise<void> {
  const server = buildApp({ watchlist }).listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("REST API", () => {
  it("paginates /transfers by (block, txIndex) tuple, newest first", async () => {
    for (const txIndex of [0, 1, 2]) {
      await seedTransfer({ evmTxHash: `0xt${txIndex}`, evmTransactionIndex: txIndex, receiverWallet: USER });
    }
    await withApp([], async (base) => {
      const page1 = await json<TransfersResponse>(await fetch(`${base}/transfers?address=${USER}&limit=2`));
      expect(page1.transfers.map((t) => t.evmTransactionIndex)).toEqual([2, 1]);
      expect(page1.nextBefore).toBe("100:1");

      const page2 = await json<TransfersResponse>(await fetch(`${base}/transfers?address=${USER}&limit=2&before=100:1`));
      expect(page2.transfers.map((t) => t.evmTransactionIndex)).toEqual([0]);
    });
  });

  it("matches sender-side and paginates across a block boundary", async () => {
    const OTHER = "0x1111111111111111111111111111111111111111";
    await seedTransfer({ evmTxHash: "0xsender", senderWallet: USER, evmBlockNumber: 101, evmTransactionIndex: 0 });
    await seedTransfer({ evmTxHash: "0xrecv", receiverWallet: USER, evmBlockNumber: 100, evmTransactionIndex: 5 });
    await seedTransfer({ evmTxHash: "0xother", senderWallet: OTHER, evmBlockNumber: 101, evmTransactionIndex: 1 });
    type Row = { evmTxHash: string; evmBlockNumber: number; evmTransactionIndex: number };
    await withApp([], async (base) => {
      // Sender + receiver rows for USER, newest first across blocks; the foreign row is excluded.
      const all = await json<{ transfers: Row[] }>(await fetch(`${base}/transfers?address=${USER}`));
      expect(all.transfers.map((t) => t.evmTxHash)).toEqual(["0xsender", "0xrecv"]);

      // before=101:0 → strictly-older tuples only: the cross-block `block < 101`
      // arm yields just the receiver row, proving the $or composes under $and.
      const page = await json<{ transfers: Row[] }>(await fetch(`${base}/transfers?address=${USER}&before=101:0`));
      expect(page.transfers.map((t) => t.evmTxHash)).toEqual(["0xrecv"]);
    });
  });

  it("400s an invalid address", async () => {
    await withApp([], async (base) => {
      const res = await fetch(`${base}/transfers?address=nope`);
      expect(res.status).toBe(400);
      const body = await json<ErrorResponse>(res);
      expect(body.error.code).toBe("INVALID_INPUT");
    });
  });

  it("returns the JSON error envelope (not HTML) for an unmatched route", async () => {
    await withApp([], async (base) => {
      const res = await fetch(`${base}/no-such-route`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toMatch(/application\/json/);
      const body = await json<ErrorResponse>(res);
      expect(body.error.code).toBe("NOT_FOUND");
    });
  });

  it("resolves /transfer/:hash by EVM/official/HL hash; 404 when absent, 400 when malformed", async () => {
    const evm = `0x${"a".repeat(64)}`;
    const official = `0x${"b".repeat(64)}`;
    const hl = `0x${"c".repeat(64)}`;
    await seedTransfer({ evmTxHash: evm, evmTxHashOfficial: official, hlTxHash: hl, receiverWallet: USER });
    await withApp([], async (base) => {
      expect((await fetch(`${base}/transfer/${evm}`)).status).toBe(200);
      expect((await fetch(`${base}/transfer/${official}`)).status).toBe(200);
      expect((await fetch(`${base}/transfer/${hl}`)).status).toBe(200);
      expect((await fetch(`${base}/transfer/0x${"d".repeat(64)}`)).status).toBe(404); // well-formed, absent
      expect((await fetch(`${base}/transfer/not-a-hash`)).status).toBe(400); // malformed → 400, not 404
    });
  });

  it("/healthz is 200 with fresh heartbeats", async () => {
    await advanceCursor(100);
    await bumpPrimary({ heartbeatAt: new Date(), primaryRpcOk: true, chainHeadBlockNumber: 103 });
    await bumpEnrichment({ heartbeatAt: new Date(), enrichmentQueueDepth: 0, oldestQueuedAgeMs: null });
    await withApp([], async (base) => {
      const res = await fetch(`${base}/healthz`);
      expect(res.status).toBe(200);
      const body = await json<HealthzResponse>(res);
      expect(body.headLag).toBe(3);
      expect(body.stale).toBeUndefined();
    });
  });

  it("/healthz is 503 + stale:true when heartbeats are absent", async () => {
    await withApp([], async (base) => {
      const res = await fetch(`${base}/healthz`);
      expect(res.status).toBe(503);
      expect((await json<HealthzResponse>(res)).stale).toBe(true);
    });
  });

  it("/healthz stays 200 with primaryRpcOk:false when alive-but-RPC-failing (deliberate, not a 503)", async () => {
    // A loop that's alive but failing archive RPC keeps a fresh heartbeat with
    // primaryRpcOk:false. /healthz must NOT 503 (restart can't fix the upstream);
    // the sick state surfaces in the body + Prometheus head-lag/last-success.
    await advanceCursor(100);
    await bumpPrimary({ heartbeatAt: new Date(), primaryRpcOk: false, chainHeadBlockNumber: 103 });
    await bumpEnrichment({ heartbeatAt: new Date(), enrichmentQueueDepth: 0, oldestQueuedAgeMs: null });
    await withApp([], async (base) => {
      const res = await fetch(`${base}/healthz`);
      expect(res.status).toBe(200);
      const body = await json<{ primaryRpcOk: boolean; stale?: boolean }>(res);
      expect(body.primaryRpcOk).toBe(false);
      expect(body.stale).toBeUndefined();
    });
  });

  it("/readyz is 200 (Mongo up) regardless of worker freshness; /livez is shallow", async () => {
    // No worker heartbeats seeded: /healthz is stale (503), but the API is up
    // with Mongo reachable, so the container probe (/readyz) is 200 — decoupled.
    await withApp([], async (base) => {
      const readyz = await fetch(`${base}/readyz`);
      expect(readyz.status).toBe(200);
      expect((await json<{ ok: boolean }>(readyz)).ok).toBe(true);
      expect((await fetch(`${base}/healthz`)).status).toBe(503);

      const livez = await fetch(`${base}/livez`);
      expect(livez.status).toBe(200);
      expect((await json<{ ok: boolean }>(livez)).ok).toBe(true);
    });
  });

  it("/watchlist returns per-address transfer counts", async () => {
    await seedTransfer({ evmTxHash: "0xa", receiverWallet: USER });
    await seedTransfer({ evmTxHash: "0xb", evmTransactionIndex: 1, senderWallet: USER });
    await withApp([USER], async (base) => {
      const body = await json<WatchlistResponse>(await fetch(`${base}/watchlist`));
      expect(body.watchlist).toEqual([{ address: USER, count: 2 }]);
    });
  });

  it("/metrics exposes API-local metrics only (no Mongo-derived gauges)", async () => {
    await withApp([], async (base) => {
      const text = await (await fetch(`${base}/metrics`)).text();
      expect(text).toContain("hl_indexer_log_events_total");
      expect(text).toContain('service="api"');
      // index state is worker-owned / in /healthz — never on the API scrape path
      expect(text).not.toContain("hl_indexer_cursor_block_number");
      expect(text).not.toContain("hl_indexer_pending_hl");
    });
  });
});
