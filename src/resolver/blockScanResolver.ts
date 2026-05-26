import type { BlockWithTxs } from '../clients/evmRpc.js';
import type { SystemTx } from '../domain/types.js';
import type { BlockSource } from './blockSource.js';

/** Minimal RPC surface the block-scan fallback needs. */
export interface BlockScanRpc {
  getBlockWithTxs(block: number): Promise<BlockWithTxs | null>;
}

/**
 * Fallback resolver for endpoints lacking `eth_getSystemTxsByBlockNumber`
 * (e.g. nanoreth archive): system txs are identified inside the full block by
 * `gasPrice == 0`.
 * The nanoreth hash is read directly from the response.
 */
export function createBlockScanResolver(rpc: BlockScanRpc): BlockSource {
  return {
    source: 'block_scan',
    async enumerate(block: number): Promise<SystemTx[]> {
      const b = await rpc.getBlockWithTxs(block);
      // A null block is unreadable (not "present with no system txs") — throw so
      // systemTxsInRange's per-block try/catch falls back. A present block with no
      // gasPrice==0 txs still returns [] below (no fallback — empty blocks are normal).
      if (!b) throw new Error(`block ${block} unavailable (block_scan)`);
      return b.transactions
        .filter((t) => t.gasPrice === 0n)
        .map((raw) => ({
          blockNumber: raw.blockNumber,
          txIndex: raw.txIndex,
          from: raw.from,
          to: raw.to,
          value: raw.value,
          input: raw.input,
          gasPrice: raw.gasPrice,
          nonce: raw.nonce,
          gas: raw.gas,
          nanorethHash: raw.hash,
          officialHash: null,
          source: 'block_scan' as const,
        }));
    },
  };
}
