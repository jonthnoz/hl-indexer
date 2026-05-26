import { canonicalHash } from '../domain/canonicalHash.js';
import type { RawTx } from '../clients/evmRpc.js';
import type { SystemTx } from '../domain/types.js';
import type { BlockSource } from './blockSource.js';

/** Minimal RPC surface the system_txs method needs. */
export interface SystemTxsRpc {
  getSystemTxsByBlockNumber(block: number): Promise<RawTx[]>;
}

function toSystemTx(raw: RawTx, chainId: number): SystemTx {
  return {
    blockNumber: raw.blockNumber,
    txIndex: raw.txIndex,
    from: raw.from,
    to: raw.to,
    value: raw.value,
    input: raw.input,
    gasPrice: raw.gasPrice,
    nonce: raw.nonce,
    gas: raw.gas,
    // The endpoint returns the official-convention hash; recompute the addressable one.
    nanorethHash: canonicalHash(
      {
        nonce: raw.nonce,
        gasPrice: raw.gasPrice,
        gas: raw.gas,
        to: raw.to,
        value: raw.value,
        input: raw.input,
        from: raw.from,
      },
      chainId,
    ),
    officialHash: raw.hash,
    source: 'system_txs',
  };
}

/** Preferred resolver: enumerates system txs directly via `eth_getSystemTxsByBlockNumber`. */
export function createSystemTxsResolver(rpc: SystemTxsRpc, chainId: number): BlockSource {
  return {
    source: 'system_txs',
    async enumerate(block: number): Promise<SystemTx[]> {
      const raws = await rpc.getSystemTxsByBlockNumber(block);
      return raws.map((r) => toSystemTx(r, chainId));
    },
  };
}
