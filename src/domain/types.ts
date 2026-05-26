/**
 * Shared domain types. Pure data shapes — no behavior, no I/O.
 *
 * Naming note: fields that mirror raw Hyperliquid / EVM JSON keep their exact
 * wire spelling (e.g. `evm_extra_wei_decimals` is snake_case while the rest of
 * the Hyperliquid API is camelCase) so parsing stays a 1:1 mapping.
 */

/** A token's EVM link as reported by `spotMeta`. `null` for HYPE (native) and unlinked tokens. */
export interface EvmContract {
  address: string;
  /** Difference between Core `weiDecimals` and the EVM ERC20 decimals (range [-2, 18]). */
  evm_extra_wei_decimals: number;
}

/** One entry of the `spotMeta.tokens` array. */
export interface SpotToken {
  name: string;
  index: number;
  weiDecimals: number;
  evmContract: EvmContract | null;
}

/** The `delta` object inside a `userNonFundingLedgerUpdates` row. Only fields we use are typed. */
export interface LedgerDelta {
  type: string;
  token?: string;
  amount?: string;
  sourceDex?: string;
  destinationDex?: string;
  user?: string;
  destination?: string;
  usdcValue?: string;
  fee?: string;
  nativeTokenFee?: string;
}

/** One row from `userNonFundingLedgerUpdates`. */
export interface LedgerRow {
  time: number;
  hash: string;
  delta: LedgerDelta;
}

/** Per-wallet ingestion cursor (restart safety). */
export interface Cursor {
  /** Next-fetch `startTime` (inclusive). */
  lastTime: number;
  /** `hash`es already processed at exactly `lastTime`; skipped on the next page. */
  seenHashesAtLastTime: string[];
}

/** A HyperEVM system transaction, normalized from either RPC method. */
export interface SystemTx {
  blockNumber: number;
  txIndex: number;
  from: string;
  to: string;
  value: bigint;
  input: string;
  gasPrice: bigint;
  nonce: bigint;
  gas: bigint;
  /** Addressable nanoreth-convention hash (recomputed or read directly). */
  nanorethHash: string;
  /** Official-convention hash; present only via the `system_txs` method. */
  officialHash: string | null;
  /** Which resolution method produced this tx (carried from the BlockSource, not re-derived). */
  source: EvmHashSource;
}

/** Raw fields needed to recompute a system-tx hash via RLP. */
export interface HashFields {
  nonce: bigint;
  gasPrice: bigint;
  gas: bigint;
  to: string;
  value: bigint;
  input: string;
  from: string;
}

/** Which resolution method produced a record's hashes. */
export type EvmHashSource = 'system_txs' | 'block_scan';

/** Lifecycle of a stored transfer. */
export type TransferStatus = 'pending' | 'matched' | 'unresolved';
