// Query/param validation for the REST endpoints. Throws ApiError(INVALID_INPUT)
// with a readable message on bad input.

import { ApiError } from "./errors.js";

const ADDRESS = /^0x[0-9a-f]{40}$/;
const TX_HASH = /^0x[0-9a-f]{64}$/;
const MAX_TX_INDEX = 100_000;

/** EVM, official, and HyperCore tx hashes are all 0x-prefixed 32-byte hex. */
export function parseHashParam(raw: unknown): string {
  const hash = typeof raw === "string" ? raw.toLowerCase() : "";
  if (!TX_HASH.test(hash)) {
    throw new ApiError("INVALID_INPUT", "hash must be a 0x-prefixed 32-byte hex hash");
  }
  return hash;
}

export interface TransfersQuery {
  address: string;
  limit: number;
  before?: { block: number; txIndex: number };
}

export function parseTransfersQuery(raw: Record<string, unknown>): TransfersQuery {
  const address = typeof raw.address === "string" ? raw.address.toLowerCase() : "";
  if (!ADDRESS.test(address)) {
    throw new ApiError("INVALID_INPUT", "address must be a 0x-prefixed 40-hex address");
  }

  let limit = 50;
  if (raw.limit !== undefined) {
    const n = Number(raw.limit);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new ApiError("INVALID_INPUT", "limit must be an integer in 1..200");
    }
    limit = n;
  }

  let before: TransfersQuery["before"];
  if (raw.before !== undefined) {
    const m = /^(\d+):(\d+)$/.exec(String(raw.before));
    if (m === null) {
      throw new ApiError("INVALID_INPUT", "before must be <blockNumber>:<txIndex>");
    }
    // Guard against precision loss: `\d+` admits arbitrarily long digit strings,
    // and a block past 2^53 would silently corrupt the `$lt` comparison.
    const block = Number(m[1]);
    if (!Number.isSafeInteger(block)) {
      throw new ApiError("INVALID_INPUT", "before blockNumber out of range");
    }
    // Sanity-cap the in-block ordinal only; the block number is bounded above.
    const txIndex = Number(m[2]);
    if (txIndex > MAX_TX_INDEX) {
      throw new ApiError("INVALID_INPUT", `before txIndex exceeds ${MAX_TX_INDEX}`);
    }
    before = { block, txIndex };
  }

  return { address, limit, ...(before !== undefined && { before }) };
}
