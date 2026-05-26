// Pure classification of RPC / HTTP failures into the domain error union.
// Kept free of viem/fetch specifics: inspects duck-typed properties along
// the error's cause chain so it's trivially testable with plain objects.

import { RATE_LIMIT_MAX_WAIT_MS } from "../config/constants.js";
import { RateLimitedError, TransientRpcError } from "../domain/types.js";

const JSON_RPC_RATE_LIMITED = -32005;

/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date), capped. Null if absent/unparseable. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): Date | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const trimmed = value.trim();

  let waitMs: number | null = null;
  if (/^\d+$/.test(trimmed)) {
    waitMs = Number(trimmed) * 1000;
  } else {
    const date = Date.parse(trimmed);
    if (!Number.isNaN(date)) waitMs = date - nowMs;
  }

  if (waitMs === null || waitMs < 0) return null;
  return new Date(nowMs + Math.min(waitMs, RATE_LIMIT_MAX_WAIT_MS));
}

/** Walk `err` and its `.cause` chain looking for a numeric property. */
function findNumber(err: unknown, key: "status" | "code"): number | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 10 && cur !== null && typeof cur === "object"; depth += 1) {
    const v = (cur as Record<string, unknown>)[key];
    if (typeof v === "number") return v;
    cur = (cur as Record<string, unknown>).cause;
  }
  return undefined;
}

function findHeaderRetryAfter(err: unknown): string | null | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 10 && cur !== null && typeof cur === "object"; depth += 1) {
    const headers = (cur as Record<string, unknown>).headers;
    if (headers && typeof (headers as Headers).get === "function") {
      return (headers as Headers).get("retry-after");
    }
    cur = (cur as Record<string, unknown>).cause;
  }
  return undefined;
}

export interface ClassifiedError {
  outcome: "rate_limited" | "error";
  thrown: RateLimitedError | TransientRpcError;
}

/**
 * Classify an archive (JSON-RPC over HTTP) failure. Rate-limited on HTTP 429
 * or JSON-RPC `-32005`; everything else is transient. `retryAt` is parsed
 * from `Retry-After` when present (429 only), else null.
 */
export function classifyArchiveError(err: unknown, nowMs: number = Date.now()): ClassifiedError {
  const status = findNumber(err, "status");
  const code = findNumber(err, "code");
  if (status === 429 || code === JSON_RPC_RATE_LIMITED) {
    const retryAt = status === 429 ? parseRetryAfter(findHeaderRetryAfter(err), nowMs) : null;
    return {
      outcome: "rate_limited",
      thrown: new RateLimitedError(`archive rate-limited (status=${status ?? "-"}, code=${code ?? "-"})`, retryAt),
    };
  }
  return {
    outcome: "error",
    thrown: new TransientRpcError(`archive call failed: ${describe(err)}`, { cause: err }),
  };
}

/** Classify an HL info (REST) failure. Rate-limited on HTTP 429; else transient. */
export function classifyHlError(err: unknown, nowMs: number = Date.now()): ClassifiedError {
  const status = findNumber(err, "status");
  if (status === 429) {
    return {
      outcome: "rate_limited",
      thrown: new RateLimitedError("hl info rate-limited (429)", parseRetryAfter(findHeaderRetryAfter(err), nowMs)),
    };
  }
  return {
    outcome: "error",
    thrown: new TransientRpcError(`hl info call failed: ${describe(err)}`, { cause: err }),
  };
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
