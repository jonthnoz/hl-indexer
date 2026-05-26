// HL Core info wrapper (REST). Per-call AbortController timeout, zod-validated
// responses. The ledger lookup feeds the counter (ok|empty|rate_limited|error);
// spotMeta does not (failures are a worker warn log only).

import { z } from "zod";

import { HL_INFO_TIMEOUT_MS } from "../config/constants.js";
import type { HlLedgerRecord, TokenMeta } from "../domain/types.js";
import { TransientRpcError } from "../domain/types.js";
import type { OutcomeCounter } from "./archiveClient.js";
import { classifyHlError } from "./classify.js";
import { HYPE_SYSTEM_ADDR, deriveSystemAddress } from "../domain/systemAddress.js";

const HYPE_TOKEN_NAME = "HYPE";

const ledgerRecordSchema = z.object({
  hash: z.string(),
  time: z.number(),
  delta: z.object({
    type: z.string(),
    user: z.string(),
    destination: z.string(),
    token: z.string(),
    amount: z.string(),
  }),
});
const ledgerResponseSchema = z.array(ledgerRecordSchema.passthrough());

const spotTokenSchema = z.object({
  name: z.string(),
  index: z.number(),
  weiDecimals: z.number(),
  evmContract: z
    .object({ address: z.string(), evm_extra_wei_decimals: z.number() })
    .nullable(),
});
const spotMetaSchema = z.object({ tokens: z.array(spotTokenSchema) });

export type FetchFn = typeof fetch;

export interface HlInfoClientOptions {
  ledgerCounter: OutcomeCounter;
  fetchFn?: FetchFn;
}

export interface LedgerQuery {
  user: string;
  startTime: number;
  endTime: number;
}

export class HlInfoClient {
  private readonly url: string;
  private readonly ledgerCounter: OutcomeCounter;
  private readonly fetchFn: FetchFn;

  constructor(url: string, opts: HlInfoClientOptions) {
    this.url = url;
    this.ledgerCounter = opts.ledgerCounter;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async post(body: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HL_INFO_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        // Surface status + headers so classify can read 429 / Retry-After.
        throw Object.assign(new Error(`hl info http ${res.status}`), {
          status: res.status,
          headers: res.headers,
        });
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Backward HL ledger lookup. Increments the outcome counter; throws on rate-limit/error. */
  async userNonFundingLedgerUpdates(query: LedgerQuery): Promise<HlLedgerRecord[]> {
    let raw: unknown;
    try {
      raw = await this.post({
        type: "userNonFundingLedgerUpdates",
        user: query.user,
        startTime: query.startTime,
        endTime: query.endTime,
      });
    } catch (err) {
      const classified = classifyHlError(err);
      this.ledgerCounter.inc({ outcome: classified.outcome });
      throw classified.thrown;
    }

    const parsed = ledgerResponseSchema.safeParse(raw);
    if (!parsed.success) {
      this.ledgerCounter.inc({ outcome: "error" });
      throw new TransientRpcError(`hl ledger response malformed: ${parsed.error.message}`);
    }

    this.ledgerCounter.inc({ outcome: parsed.data.length === 0 ? "empty" : "ok" });
    return parsed.data as HlLedgerRecord[];
  }

  /**
   * spotMeta → TokenMeta list, restricted to HYPE plus ERC20-linked tokens.
   * Unlinked non-HYPE tokens are dropped: they can't originate a bridge
   * system tx, and emitting them with `evmContract: null` would collide
   * with the HYPE/native marker. So `evmContract === null` ⟺ HYPE in the
   * result. No counter; caller warn-logs on failure.
   */
  async spotMeta(): Promise<TokenMeta[]> {
    const raw = await this.post({ type: "spotMeta" });
    const parsed = spotMetaSchema.safeParse(raw);
    if (!parsed.success) {
      throw new TransientRpcError(`spotMeta response malformed: ${parsed.error.message}`);
    }
    return parsed.data.tokens
      .filter((t) => t.name === HYPE_TOKEN_NAME || t.evmContract !== null)
      .map((t) => {
        // Only the actual HYPE token uses the explicit 0x2222… address and
        // native 18 decimals; every other token derives its address from index.
        const isHype = t.name === HYPE_TOKEN_NAME;
        return {
          index: t.index,
          name: t.name,
          systemAddress: isHype ? HYPE_SYSTEM_ADDR : deriveSystemAddress(t.index),
          evmContract: t.evmContract?.address.toLowerCase() ?? null,
          evmDecimals: isHype ? 18 : t.weiDecimals + (t.evmContract?.evm_extra_wei_decimals ?? 0),
        };
      });
  }
}
