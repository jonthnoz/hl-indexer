import { describe, expect, it, vi } from "vitest";

import { ArchiveClient, type OutcomeCounter, type RpcRequest } from "../../src/clients/archiveClient.js";
import { TokenBucket } from "../../src/clients/rateLimiter.js";
import { RateLimitedError, TransientRpcError } from "../../src/domain/types.js";

function fakeCounter(): OutcomeCounter & { calls: Record<string, string>[] } {
  const calls: Record<string, string>[] = [];
  return { calls, inc: (labels) => calls.push(labels) };
}

/** Real bucket with an instant virtual clock — never blocks the test. */
function instantBucket(rate = 1000): TokenBucket {
  let t = 0;
  return new TokenBucket(rate, { now: () => t, sleep: async (ms) => void (t += ms) });
}

function make(request: RpcRequest, opts: Partial<{ counter: ReturnType<typeof fakeCounter>; bucket: TokenBucket }> = {}) {
  const counter = opts.counter ?? fakeCounter();
  const bucket = opts.bucket ?? instantBucket();
  const client = new ArchiveClient("http://unused", { request, bucket, counter });
  return { client, counter, bucket };
}

describe("ArchiveClient", () => {
  it("getBlockNumber parses hex and counts ok", async () => {
    const { client, counter } = make(async () => "0x10");
    expect(await client.getBlockNumber()).toBe(16);
    expect(counter.calls).toEqual([{ outcome: "ok" }]);
  });

  it("getBlockByNumber requests with hex block + withTxs and counts ok", async () => {
    const request = vi.fn(async () => ({ number: "0x10", timestamp: "0x1", transactions: [] }));
    const { client, counter } = make(request);
    const block = await client.getBlockByNumber(16, true);
    expect(request).toHaveBeenCalledWith({ method: "eth_getBlockByNumber", params: ["0x10", true] });
    expect(block.number).toBe("0x10");
    expect(counter.calls).toEqual([{ outcome: "ok" }]);
  });

  it("maps HTTP 429 to RateLimitedError and counts rate_limited", async () => {
    const { client, counter } = make(async () => {
      throw { status: 429, headers: new Headers({ "retry-after": "30" }) };
    });
    await expect(client.getBlockNumber()).rejects.toBeInstanceOf(RateLimitedError);
    expect(counter.calls).toEqual([{ outcome: "rate_limited" }]);
  });

  it("maps JSON-RPC -32005 to RateLimitedError(retryAt=null)", async () => {
    const { client } = make(async () => {
      throw { code: -32005 };
    });
    await expect(client.getBlockNumber()).rejects.toMatchObject({ name: "RateLimitedError", retryAt: null });
  });

  it("maps other failures to TransientRpcError and counts error", async () => {
    const { client, counter } = make(async () => {
      throw new Error("socket hang up");
    });
    await expect(client.getBlockNumber()).rejects.toBeInstanceOf(TransientRpcError);
    expect(counter.calls).toEqual([{ outcome: "error" }]);
  });

  it("maps a null block (lagging pool node) to TransientRpcError and counts error", async () => {
    const { client, counter } = make(async () => null);
    await expect(client.getBlockByNumber(16, true)).rejects.toBeInstanceOf(TransientRpcError);
    expect(counter.calls).toEqual([{ outcome: "error" }]);
  });

  it("getBlocksByNumber surfaces a null block as a rejected settle result", async () => {
    const request: RpcRequest = async ({ params }) =>
      (params as string[])[0] === "0x2" ? null : { number: (params as string[])[0], timestamp: "0x1", transactions: [] };
    const { client } = make(request);
    const results = await client.getBlocksByNumber([1, 2, 3]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });

  it("getBlocksByNumber returns per-block settle results and counts each subrequest", async () => {
    const request: RpcRequest = async ({ params }) => {
      const hex = (params as string[])[0];
      if (hex === "0x2") throw { code: -32005 };
      return { number: hex, timestamp: "0x1", transactions: [] };
    };
    const { client, counter } = make(request);
    const results = await client.getBlocksByNumber([1, 2, 3]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    // three subrequests → three counter increments
    expect(counter.calls).toHaveLength(3);
    expect(counter.calls.filter((c) => c.outcome === "rate_limited")).toHaveLength(1);
  });

  it("acquires one token per subrequest", async () => {
    const bucket = instantBucket();
    const spy = vi.spyOn(bucket, "acquire");
    const { client } = make(async ({ params }) => ({ number: (params as string[])[0], timestamp: "0x1", transactions: [] }), { bucket });
    await client.getBlocksByNumber([1, 2, 3]);
    expect(spy).toHaveBeenCalledWith(3);
  });
});
