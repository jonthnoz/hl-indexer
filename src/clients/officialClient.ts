// Official RPC wrapper: the canonical verification oracle. Hard-capped at 100
// req/min per IP, so a conservative token bucket paces it (the verifier is its
// only consumer — low volume). System txs come from the dedicated
// eth_getSystemTxsByBlockNumber method (the official RPC does NOT return them
// inline in eth_getBlockByNumber). Outcome counting lives in the verifier,
// which already knows ok/mismatch/lag/rpc_error.

import { createPublicClient, http } from "viem";

import { OFFICIAL_RPC_TIMEOUT_MS, OFFICIAL_RPS_CEILING } from "../config/constants.js";
import type { RawEvmTx } from "../domain/types.js";
import { classifyArchiveError } from "./classify.js";
import { TokenBucket } from "./rateLimiter.js";
import type { RpcRequest } from "./archiveClient.js";

export interface OfficialClientOptions {
  /** Defaults to a bucket at OFFICIAL_RPS_CEILING (capacity 2: one sample's head + set). */
  bucket?: TokenBucket;
  /** Injectable transport for tests; defaults to a viem http client. */
  request?: RpcRequest;
}

function viemRequest(url: string): RpcRequest {
  const client = createPublicClient({
    transport: http(url, { timeout: OFFICIAL_RPC_TIMEOUT_MS }),
  });
  return (args) => client.request(args as Parameters<typeof client.request>[0]);
}

function toBlockHex(block: number): string {
  return `0x${block.toString(16)}`;
}

export class OfficialClient {
  private readonly request: RpcRequest;
  private readonly bucket: TokenBucket;

  constructor(url: string, opts: OfficialClientOptions = {}) {
    this.request = opts.request ?? viemRequest(url);
    this.bucket = opts.bucket ?? new TokenBucket(OFFICIAL_RPS_CEILING, undefined, Math.max(2, OFFICIAL_RPS_CEILING));
  }

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    await this.bucket.acquire(1);
    try {
      return (await this.request({ method, params })) as T;
    } catch (err) {
      throw classifyArchiveError(err).thrown;
    }
  }

  async getBlockNumber(): Promise<number> {
    return Number(BigInt(await this.call<string>("eth_blockNumber", [])));
  }

  /** System txs in the official convention (r=0, s=0, v=chainId*2+35). */
  async getSystemTxsByBlockNumber(block: number): Promise<RawEvmTx[]> {
    return this.call<RawEvmTx[]>("eth_getSystemTxsByBlockNumber", [toBlockHex(block)]);
  }
}
