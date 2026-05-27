// Domain types. No I/O, no framework imports — kept pure so the rest of
// the codebase can depend on this module freely.

export const TransferStatus = {
  Matched: "matched",
  PendingHl: "pending_hl",
  EnrichFailed: "enrich_failed",
  Unclassified: "unclassified",
} as const;
export type TransferStatus = (typeof TransferStatus)[keyof typeof TransferStatus];

export const UnclassifiedReason = {
  UnknownSystemAddress: "unknown_system_address",
  UnknownSelector: "unknown_selector",
} as const;
export type UnclassifiedReason = (typeof UnclassifiedReason)[keyof typeof UnclassifiedReason];

/** Per-token metadata held in the in-memory token map. */
export interface TokenMeta {
  /** spot index (0-based across HL's spotMeta universe). */
  readonly index: number;
  /** "PURR", "UBTC", … */
  readonly name: string;
  /** Derived system address (HYPE = `0x2222…2222`, others = `0x20…<index>`). */
  readonly systemAddress: string;
  /** EVM contract address linked to this token; `null` for HYPE (native gas). */
  readonly evmContract: string | null;
  /** Authoritative EVM-side scale: `weiDecimals + evm_extra_wei_decimals` for ERC20s, 18 for HYPE. */
  readonly evmDecimals: number;
  /**
   * On-chain `decimals()` if observed. Diagnostic only — the hot path uses
   * `evmDecimals` because the linked contract isn't guaranteed conforming.
   */
  readonly erc20Decimals?: number;
}

/** Subset of an HL `userNonFundingLedgerUpdates` row we care about. */
export interface HlLedgerRecord {
  /** HL ledger hash (archive/explorer convention). */
  readonly hash: string;
  /** Ledger event timestamp in ms since epoch. */
  readonly time: number;
  readonly delta: {
    /** `"send"` (current) or `"spotTransfer"` (legacy); both are accepted. */
    readonly type: string;
    /**
     * The next four are present only on transfer-shaped deltas. Other action
     * types co-occur in a wallet's window (deposit, accountClassTransfer, …)
     * with a different delta shape, so they're optional — the matcher's
     * eligibility filter is what decides bridge-ness.
     */
    /** Wallet that owns the HL-side action. Becomes `senderWallet` on the matched row. */
    readonly user?: string;
    /** Bridge destination — must equal the token's system address for a Core→EVM bridge. */
    readonly destination?: string;
    /** Token symbol (e.g. `"PURR"`). */
    readonly token?: string;
    /** Human-readable decimal string (e.g. `"1222.0"`). */
    readonly amount?: string;
  };
}

/** Minimal shape of a HyperEVM tx as we receive it from the archive client. */
export interface RawEvmTx {
  readonly hash: string;
  /** Hex string, e.g. `"0x0"`. */
  readonly type: string;
  readonly from: string;
  /** Contract or recipient — may be `null` for contract creation (irrelevant here). */
  readonly to: string | null;
  /** Hex bigint. */
  readonly value: string;
  /** Hex bigint. */
  readonly gasPrice: string;
  /** Hex bigint. */
  readonly gas: string;
  /** Hex bigint. */
  readonly nonce: string;
  /** Calldata. */
  readonly input: string;
  /** Hex; archive convention = `0x1`, official convention = `0x0`. */
  readonly r: string;
  /** Hex; archive convention = `from` as uint256, official = `0x0`. */
  readonly s: string;
  /** Hex; archive convention = `chainId*2+36`, official = `chainId*2+35`. */
  readonly v: string;
  readonly transactionIndex: string;
}

/** Returned by the classifier when the input *is* a system tx. */
export type ClassifyResult =
  | {
      readonly kind: "pending_hl";
      readonly receiverWallet: string;
      readonly amountWei: bigint;
      readonly tokenName: string;
      readonly tokenSystemAddress: string;
      readonly tokenEvmContract: string | null;
      readonly tokenContractMismatch: boolean;
      readonly evmDecimals: number;
    }
  | {
      readonly kind: "unclassified";
      readonly reason: UnclassifiedReason;
      readonly tokenSystemAddress: string;
      /** Decoded only for `unknown_system_address` + `0xa9059cbb` selector. */
      readonly receiverWallet?: string;
      readonly amountWei?: bigint;
      readonly tokenEvmContract?: string | null;
      /** Set when decoded fields are absent — preserves the raw input for ops. */
      readonly rawInput?: string;
    };

/**
 * Thrown by the archive RPC and HL info wrappers when the upstream signals
 * rate-limiting. `retryAt` is parsed from `Retry-After` when present; `null`
 * otherwise — JSON-RPC `-32005` has no HTTP header semantics, and many plain
 * 429s omit the header. The calling loop is responsible for the backoff
 * policy on `null` (exponential for archive; HL-specific carve-out for the
 * ledger lookup).
 */
export class RateLimitedError extends Error {
  readonly retryAt: Date | null;

  constructor(message: string, retryAt: Date | null) {
    super(message);
    this.name = "RateLimitedError";
    this.retryAt = retryAt;
  }
}

/** Network, 5xx, timeout — anything transient that's not rate-limiting. */
export class TransientRpcError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransientRpcError";
  }
}
