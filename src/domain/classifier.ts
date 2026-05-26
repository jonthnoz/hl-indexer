// System-tx detection and classification.

import { recomputeOfficialHash } from "./phantomHash.js";
import { looksLikeSystemAddress } from "./systemAddress.js";
import type { ClassifyResult, RawEvmTx, TokenMeta } from "./types.js";
import { UnclassifiedReason } from "./types.js";

const SYSTEM_TX_TYPE = "0x0";
const SYSTEM_GAS_PRICE = "0x0";
const ERC20_TRANSFER_SELECTOR = "0xa9059cbb";
const ARCHIVE_R_SENTINEL = "0x1";

/**
 * Token map view used by the classifier — keyed by lowercased system
 * address. The full TokenMap module (token-refresh loop) builds and
 * refreshes this; the classifier only reads.
 */
export interface TokenLookup {
  get(systemAddress: string): TokenMeta | undefined;
  has(systemAddress: string): boolean;
}

export type SystemTxKind = "ignore" | "known_system" | "structural_unknown";

/**
 * Triage a block tx for the primary loop. The gate is `type=0x0 &&
 * gasPrice=0`; then `from` is either a known system address, a
 * structurally-valid-but-unknown one (`structural_unknown` → the loop
 * refreshes spotMeta and re-checks, persisting unknown_system_address
 * if still unknown), or neither (`ignore`). Using this as the loop's
 * filter — rather than `isSystemTx` alone — keeps the cache-miss path
 * from being silently skipped.
 */
export function detectSystemTx(
  tx: RawEvmTx,
  knownSystemAddresses: ReadonlySet<string>,
): SystemTxKind {
  if (tx.type !== SYSTEM_TX_TYPE || tx.gasPrice !== SYSTEM_GAS_PRICE) return "ignore";
  const from = tx.from.toLowerCase();
  if (knownSystemAddresses.has(from)) return "known_system";
  if (looksLikeSystemAddress(from)) return "structural_unknown";
  return "ignore";
}

/** True only for a known system tx. Equivalent to `detectSystemTx(...) === "known_system"`. */
export function isSystemTx(tx: RawEvmTx, knownSystemAddresses: ReadonlySet<string>): boolean {
  return detectSystemTx(tx, knownSystemAddresses) === "known_system";
}

/**
 * Verifier-only invariant: on the archive payload every system tx should
 * carry the sentinel `r === "0x1"`. Used by the hash-verification spot-check;
 * deliberately NOT part of the detection predicate (the official RPC uses a
 * different signature convention).
 */
export function archiveSentinelOk(tx: RawEvmTx): boolean {
  return tx.r === ARCHIVE_R_SENTINEL;
}

/**
 * Decode an ERC20 `transfer(address,uint256)` call. Returns `null` if
 * the input doesn't carry the selector or is malformed.
 */
export function decodeErc20Transfer(input: string): { to: string; amount: bigint } | null {
  if (!input.toLowerCase().startsWith(ERC20_TRANSFER_SELECTOR)) return null;
  const body = input.slice(ERC20_TRANSFER_SELECTOR.length);
  if (body.length !== 128) return null; // 32 bytes address + 32 bytes amount
  const addressHex = `0x${body.slice(24, 64)}`.toLowerCase();
  const amountHex = `0x${body.slice(64, 128)}`;
  if (!/^0x[0-9a-f]{40}$/.test(addressHex)) return null;
  return { to: addressHex, amount: BigInt(amountHex) };
}

/**
 * Classify a confirmed system tx. The caller must have already proven
 * `isSystemTx(tx, …) === true`; this function only handles the branching.
 *
 * Returns either a `pending_hl` classification with decoded fields, or
 * an `unclassified` result with a reason. The cache-miss path (system
 * address structurally valid but not in the token map) is the
 * `unknown_system_address` reason — the caller's predicate uses the
 * known set, so reaching this function with an unknown address means
 * the caller is asking for the recovery-path treatment.
 *
 * `chainId` is only needed to recompute the official-RPC hash (callers
 * who want that should call `recomputeOfficialHash` separately).
 */
export function classify(tx: RawEvmTx, tokens: TokenLookup): ClassifyResult {
  const from = tx.from.toLowerCase();
  const tokenMeta = tokens.get(from);

  // ERC20 branch when we know the token AND the input matches the
  // ERC20 transfer selector. HYPE is a token-known case too — we branch
  // on tokenMeta.evmContract === null, which is HYPE's marker.
  if (tokenMeta) {
    if (tokenMeta.evmContract === null) {
      // HYPE: value-bearing native transfer. `to` is the recipient.
      if (tx.to === null) {
        return {
          kind: "unclassified",
          reason: UnclassifiedReason.UnknownSelector,
          tokenSystemAddress: from,
          rawInput: tx.input,
        };
      }
      return {
        kind: "pending_hl",
        receiverWallet: tx.to.toLowerCase(),
        amountWei: BigInt(tx.value),
        tokenName: tokenMeta.name,
        tokenSystemAddress: from,
        tokenEvmContract: null,
        tokenContractMismatch: false,
        evmDecimals: tokenMeta.evmDecimals,
      };
    }

    // ERC20 branch — input must carry the transfer selector.
    const decoded = decodeErc20Transfer(tx.input);
    if (decoded === null) {
      return {
        kind: "unclassified",
        reason: UnclassifiedReason.UnknownSelector,
        tokenSystemAddress: from,
        rawInput: tx.input,
      };
    }
    const observedContract = tx.to?.toLowerCase() ?? null;
    const expectedContract = tokenMeta.evmContract.toLowerCase();
    const tokenContractMismatch = observedContract !== expectedContract;
    return {
      kind: "pending_hl",
      receiverWallet: decoded.to,
      amountWei: decoded.amount,
      tokenName: tokenMeta.name,
      tokenSystemAddress: from,
      tokenEvmContract: observedContract,
      tokenContractMismatch,
      evmDecimals: tokenMeta.evmDecimals,
    };
  }

  // Cache-miss / recovery path. The token map doesn't know this system
  // address (yet). We persist enough information to (a) reclassify on
  // the next spotMeta refresh if it resolves, (b) inspect by hand if it
  // doesn't.
  const decoded = decodeErc20Transfer(tx.input);
  if (decoded !== null) {
    return {
      kind: "unclassified",
      reason: UnclassifiedReason.UnknownSystemAddress,
      tokenSystemAddress: from,
      receiverWallet: decoded.to,
      amountWei: decoded.amount,
      tokenEvmContract: tx.to?.toLowerCase() ?? null,
    };
  }
  return {
    kind: "unclassified",
    reason: UnclassifiedReason.UnknownSystemAddress,
    tokenSystemAddress: from,
    rawInput: tx.input,
  };
}

// Re-export so call sites can grab the hash recompute alongside classify().
export { recomputeOfficialHash };
