import { decodeErc20Transfer } from './calldata.js';
import { ERC20_TRANSFER_SELECTOR } from './constants.js';
import type { SystemTx } from './types.js';

/** The expected EVM-side identity of a pending bridge record. */
export interface PendingMatchInput {
  hlTxHash: string;
  hlTime: number;
  /** Lowercased recipient (== the indexed wallet for a self-bridge). */
  recipient: string;
  /** `'native'` for HYPE, else the lowercased ERC20 contract address. */
  assetKey: string;
  amountWei: bigint;
  /** Expected system-tx sender (= `hlDestination`: token system addr, or `0x2222…` for HYPE). */
  expectedFrom: string;
  /** This record's own EVM block window — a candidate must fall inside it. */
  fromBlock: number;
  toBlock: number;
}

export interface Assignment {
  hlTxHash: string;
  systemTx: SystemTx;
  /** True when chosen among >1 in-window candidate (deterministic, not causal). */
  ambiguousMatch: boolean;
}

/** The (from, recipient, asset, amount) tuple both sides are grouped by. */
function keyOf(from: string, recipient: string, assetKey: string, amountWei: bigint): string {
  return `${from.toLowerCase()}|${recipient.toLowerCase()}|${assetKey.toLowerCase()}|${amountWei.toString()}`;
}

/**
 * Derive a system tx's match key, or `null` for system txs that are neither a
 * native value transfer nor an ERC20 `transfer` (a block may also contain other
 * system operations, e.g. `coreReceiveWithData`).
 */
function systemTxKey(tx: SystemTx): string | null {
  if (tx.input === '0x' || tx.input === '') {
    return keyOf(tx.from, tx.to, 'native', tx.value);
  }
  if (!tx.input.toLowerCase().startsWith(ERC20_TRANSFER_SELECTOR)) {
    return null;
  }
  const { recipient, amount } = decodeErc20Transfer(tx.input);
  return keyOf(tx.from, recipient, tx.to, amount);
}

/**
 * Assign pending bridge records to candidate HyperEVM system txs.
 *
 * A candidate is eligible for a record only if their 4-tuple keys match AND the
 * tx's block is within the record's own window — so two same-key records at
 * different times (disjoint windows) each match their own tx.
 * Records are processed in `(hlTime, hlTxHash)` order (deterministic, restart-
 * stable — NOT a causal proxy), each taking the earliest unused in-window
 * candidate by `(blockNumber, txIndex)`. `ambiguousMatch` is set when a record
 * had >1 in-window candidate (the rare same-window collision — not observed in
 * practice); the substance (recipient/token/amount/from + block) is still
 * guaranteed, only the exact hash pairing is best-effort.
 */
export function matchPendingToSystemTxs(
  pending: PendingMatchInput[],
  txs: SystemTx[],
): Assignment[] {
  // Group txs by key, each list sorted by (blockNumber, txIndex).
  const txsByKey = new Map<string, SystemTx[]>();
  for (const tx of txs) {
    const key = systemTxKey(tx);
    if (key === null) continue; // not a bridge-credit system tx
    (txsByKey.get(key) ?? txsByKey.set(key, []).get(key)!).push(tx);
  }
  for (const list of txsByKey.values()) {
    list.sort((a, b) => a.blockNumber - b.blockNumber || a.txIndex - b.txIndex);
  }

  // Deterministic, oldest-first assignment; each tx consumed at most once.
  const ordered = [...pending].sort(
    (a, b) =>
      a.hlTime - b.hlTime || (a.hlTxHash < b.hlTxHash ? -1 : a.hlTxHash > b.hlTxHash ? 1 : 0),
  );
  const used = new Set<SystemTx>();
  const assignments: Assignment[] = [];
  for (const p of ordered) {
    const key = keyOf(p.expectedFrom, p.recipient, p.assetKey, p.amountWei);
    const inWindow = (txsByKey.get(key) ?? []).filter(
      (tx) => tx.blockNumber >= p.fromBlock && tx.blockNumber <= p.toBlock,
    );
    const chosen = inWindow.find((tx) => !used.has(tx));
    if (!chosen) continue;
    used.add(chosen);
    assignments.push({
      hlTxHash: p.hlTxHash,
      systemTx: chosen,
      ambiguousMatch: inWindow.length > 1,
    });
  }
  return assignments;
}
