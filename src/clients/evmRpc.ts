import { hexToBigInt, hexToNumber } from 'viem';
import { HttpResponseError, withRetry, type RetryOptions } from './httpRetry.js';

/** Deterministic client/capability JSON-RPC codes — retrying won't help. Other
 * codes (e.g. -32603 internal, server-defined -32000..-32099) are transient. */
const NON_RETRYABLE_RPC_CODES = new Set([-32700, -32600, -32601, -32602]);

/** A JSON-RPC error returned by the node (carries the numeric `code`, e.g. -32601). */
export class RpcError extends Error {
  /** False only for deterministic client/capability codes; true for transient ones. */
  readonly retryable: boolean;
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'RpcError';
    this.retryable = !NON_RETRYABLE_RPC_CODES.has(code);
  }
}

/** A transaction as returned by the node, normalized from hex. `hash` is whatever
 * convention the endpoint emits (official via system-txs, nanoreth via block-scan). */
export interface RawTx {
  hash: string;
  from: string;
  to: string;
  value: bigint;
  input: string;
  gasPrice: bigint;
  nonce: bigint;
  gas: bigint;
  txIndex: number;
  blockNumber: number;
}

export interface BlockWithTxs {
  number: number;
  timestamp: number;
  transactions: RawTx[];
}

export interface EvmRpc {
  request<T>(method: string, params: unknown[]): Promise<T>;
  headBlockNumber(): Promise<number>;
  getBlockHeader(block: number): Promise<{ number: number; timestamp: number } | null>;
  getBlockWithTxs(block: number): Promise<BlockWithTxs | null>;
  getSystemTxsByBlockNumber(block: number): Promise<RawTx[]>;
}

export interface EvmRpcOptions {
  url: string;
  fetchFn?: typeof fetch;
  retry?: RetryOptions;
}

const DEFAULT_RETRY: RetryOptions = { retries: 5, baseMs: 250 };

const toBlockTag = (block: number): string => `0x${block.toString(16)}`;

interface RawTxJson {
  hash: string;
  from: string;
  to: string | null;
  value: string;
  input: string;
  gasPrice: string;
  nonce: string;
  gas: string;
  transactionIndex: string;
  blockNumber: string;
}

function normalizeTx(tx: RawTxJson): RawTx {
  return {
    hash: tx.hash.toLowerCase(),
    from: tx.from.toLowerCase(),
    to: (tx.to ?? '').toLowerCase(),
    value: hexToBigInt(tx.value as `0x${string}`),
    input: tx.input,
    gasPrice: hexToBigInt(tx.gasPrice as `0x${string}`),
    nonce: hexToBigInt(tx.nonce as `0x${string}`),
    gas: hexToBigInt(tx.gas as `0x${string}`),
    txIndex: hexToNumber(tx.transactionIndex as `0x${string}`),
    blockNumber: hexToNumber(tx.blockNumber as `0x${string}`),
  };
}

/** Create a retrying JSON-RPC client for a HyperEVM endpoint. */
export function createEvmRpc(opts: EvmRpcOptions): EvmRpc {
  const fetchFn = opts.fetchFn ?? fetch;
  const retry = opts.retry ?? DEFAULT_RETRY;
  let id = 0;

  async function request<T>(method: string, params: unknown[]): Promise<T> {
    return withRetry(async (signal) => {
      const res = await fetchFn(opts.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal,
      });
      if (!res.ok) {
        throw new HttpResponseError(res.status, `EVM RPC HTTP ${res.status} for ${method}`);
      }
      const json = (await res.json()) as { result?: T; error?: { code: number; message: string } };
      if (json.error) {
        throw new RpcError(json.error.code, `${method}: ${json.error.message}`);
      }
      return json.result as T;
    }, retry);
  }

  return {
    request,

    async headBlockNumber() {
      return hexToNumber(await request<`0x${string}`>('eth_blockNumber', []));
    },

    async getBlockHeader(block) {
      const b = await request<{ number: string; timestamp: string } | null>(
        'eth_getBlockByNumber',
        [toBlockTag(block), false],
      );
      if (!b || b.number == null) return null;
      return {
        number: hexToNumber(b.number as `0x${string}`),
        timestamp: hexToNumber(b.timestamp as `0x${string}`),
      };
    },

    async getBlockWithTxs(block) {
      const b = await request<{
        number: string;
        timestamp: string;
        transactions: RawTxJson[];
      } | null>('eth_getBlockByNumber', [toBlockTag(block), true]);
      if (!b || b.number == null) return null;
      return {
        number: hexToNumber(b.number as `0x${string}`),
        timestamp: hexToNumber(b.timestamp as `0x${string}`),
        transactions: (b.transactions ?? []).map(normalizeTx),
      };
    },

    async getSystemTxsByBlockNumber(block) {
      const txs = await request<RawTxJson[]>('eth_getSystemTxsByBlockNumber', [toBlockTag(block)]);
      return (txs ?? []).map(normalizeTx);
    },
  };
}
