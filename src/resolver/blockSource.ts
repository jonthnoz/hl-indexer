import type { EvmHashSource, SystemTx } from '../domain/types.js';

/** A per-block enumerator of HyperEVM system transactions. */
export interface BlockSource {
  /** Which resolution method this source implements. */
  source: EvmHashSource;
  /** All system txs in the given block. */
  enumerate(block: number): Promise<SystemTx[]>;
}
