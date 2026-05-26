// Official RPC wrapper for the canary. Lower volume (one sample / 60s), so no
// token bucket and no call counter — the canary surfaces outcomes via
// lastCanaryStatus / canary* counters instead. System txs come from the
// dedicated eth_getSystemTxsByBlockNumber method (the official RPC does NOT
// return them inline in eth_getBlockByNumber).

import { createPublicClient, http } from "viem";

import { OFFICIAL_RPC_TIMEOUT_MS } from "../config/constants.js";
import type { RawEvmTx } from "../domain/types.js";
import { classifyArchiveError } from "./classify.js";
import type { RpcRequest } from "./archiveClient.js";

export interface OfficialClientOptions {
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

  constructor(url: string, opts: OfficialClientOptions = {}) {
    this.request = opts.request ?? viemRequest(url);
  }

  private async call<T>(method: string, params: unknown[]): Promise<T> {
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
