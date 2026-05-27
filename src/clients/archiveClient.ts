// Archive RPC wrapper: token-bucket pacing, per-call-type timeout (via viem),
// outcome classification + counter, throws RateLimitedError/TransientRpcError.
// Exposes raw JSON-RPC results (hex fields) the classifier expects.

import { createPublicClient, http } from "viem";

import { ARCHIVE_RPC_TIMEOUT_MS } from "../config/constants.js";
import type { RawEvmTx } from "../domain/types.js";
import { classifyArchiveError } from "./classify.js";
import type { TokenBucket } from "./rateLimiter.js";

export interface OutcomeCounter {
  inc(labels: Record<string, string>): void;
}

export type RpcRequest = (args: { method: string; params?: unknown[] }) => Promise<unknown>;

export interface RawBlock {
  number: string;
  timestamp: string;
  transactions: RawEvmTx[];
}

export interface ArchiveClientOptions {
  bucket: TokenBucket;
  counter: OutcomeCounter;
  /** Injectable transport for tests; defaults to a viem http client. */
  request?: RpcRequest;
}

function viemRequest(url: string): RpcRequest {
  const client = createPublicClient({
    transport: http(url, { timeout: ARCHIVE_RPC_TIMEOUT_MS, batch: true }),
  });
  return (args) => client.request(args as Parameters<typeof client.request>[0]);
}

function toBlockHex(block: number): string {
  return `0x${block.toString(16)}`;
}

export class ArchiveClient {
  private readonly request: RpcRequest;
  private readonly bucket: TokenBucket;
  private readonly counter: OutcomeCounter;

  constructor(url: string, opts: ArchiveClientOptions) {
    this.request = opts.request ?? viemRequest(url);
    this.bucket = opts.bucket;
    this.counter = opts.counter;
  }

  /** Classify + count one outcome; never acquires tokens (caller does). */
  private async rawCall<T>(method: string, params: unknown[]): Promise<T> {
    try {
      const result = await this.request({ method, params });
      // null (e.g. a block a lagging pool node doesn't have yet) → classify as
      // transient, not a raw TypeError downstream.
      if (result === null || result === undefined) throw new Error(`${method} returned null`);
      this.counter.inc({ outcome: "ok" });
      return result as T;
    } catch (err) {
      const classified = classifyArchiveError(err);
      this.counter.inc({ outcome: classified.outcome });
      throw classified.thrown;
    }
  }

  async getBlockNumber(): Promise<number> {
    await this.bucket.acquire(1);
    const hex = await this.rawCall<string>("eth_blockNumber", []);
    return Number(BigInt(hex));
  }

  async getBlockByNumber(block: number, withTxs = true): Promise<RawBlock> {
    await this.bucket.acquire(1);
    return this.rawCall<RawBlock>("eth_getBlockByNumber", [toBlockHex(block), withTxs]);
  }

  /**
   * On-chain `decimals()` via eth_call. Diagnostic only — the hot path uses
   * the protocol-defined scale, not this. Selector `0x313ce567`; the 32-byte
   * return is parsed as a uint. Throws (classified) on revert / non-conforming
   * contract, which the caller treats as "decimals unknown".
   */
  async getErc20Decimals(contract: string): Promise<number> {
    await this.bucket.acquire(1);
    const hex = await this.rawCall<string>("eth_call", [{ to: contract, data: "0x313ce567" }, "latest"]);
    if (typeof hex !== "string" || hex === "0x") {
      throw new Error(`decimals() returned empty for ${contract}`);
    }
    return Number(BigInt(hex));
  }

  /**
   * Batch-fetch a contiguous range. viem coalesces the requests into one HTTP
   * round-trip, but the rate budget still charges one token per subrequest.
   */
  async getBlocksByNumber(blocks: number[]): Promise<PromiseSettledResult<RawBlock>[]> {
    if (blocks.length === 0) return [];
    await this.bucket.acquire(blocks.length);
    return Promise.allSettled(
      blocks.map((b) => this.rawCall<RawBlock>("eth_getBlockByNumber", [toBlockHex(b), true])),
    );
  }
}
