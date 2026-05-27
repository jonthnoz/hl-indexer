import { describe, expect, it, vi } from "vitest";

import { HlInfoClient, type FetchFn } from "../../src/clients/hlInfoClient.js";
import type { OutcomeCounter } from "../../src/clients/archiveClient.js";
import type { TokenBucket } from "../../src/clients/rateLimiter.js";
import { HYPE_SYSTEM_ADDR, deriveSystemAddress } from "../../src/domain/systemAddress.js";
import { RateLimitedError, TransientRpcError } from "../../src/domain/types.js";

function fakeCounter(): OutcomeCounter & { calls: Record<string, string>[] } {
  const calls: Record<string, string>[] = [];
  return { calls, inc: (labels) => calls.push(labels) };
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: init.headers ?? { "content-type": "application/json" },
  });
}

const LEDGER_RECORD = {
  hash: "0xhl1",
  time: 1_700_000_000_000,
  delta: { type: "send", user: "0xabc", destination: deriveSystemAddress(1), token: "PURR", amount: "1.0" },
};

function make(fetchFn: FetchFn) {
  const ledgerCounter = fakeCounter();
  const client = new HlInfoClient("http://unused/info", { ledgerCounter, fetchFn });
  return { client, ledgerCounter };
}

describe("HlInfoClient.userNonFundingLedgerUpdates", () => {
  it("returns records and counts ok on a non-empty response", async () => {
    const { client, ledgerCounter } = make(async () => jsonResponse([LEDGER_RECORD]));
    const rows = await client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 1 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hash).toBe("0xhl1");
    expect(ledgerCounter.calls).toEqual([{ outcome: "ok" }]);
  });

  it("counts empty on an empty response", async () => {
    const { client, ledgerCounter } = make(async () => jsonResponse([]));
    const rows = await client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 1 });
    expect(rows).toEqual([]);
    expect(ledgerCounter.calls).toEqual([{ outcome: "empty" }]);
  });

  it("maps 429 to RateLimitedError and counts rate_limited", async () => {
    const { client, ledgerCounter } = make(async () =>
      jsonResponse({}, { status: 429, headers: { "retry-after": "5" } }),
    );
    await expect(
      client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 1 }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(ledgerCounter.calls).toEqual([{ outcome: "rate_limited" }]);
  });

  it("maps non-2xx to TransientRpcError and counts error", async () => {
    const { client, ledgerCounter } = make(async () => jsonResponse({}, { status: 503 }));
    await expect(
      client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 1 }),
    ).rejects.toBeInstanceOf(TransientRpcError);
    expect(ledgerCounter.calls).toEqual([{ outcome: "error" }]);
  });

  it("counts error on a malformed payload", async () => {
    const { client, ledgerCounter } = make(async () => jsonResponse([{ hash: "0xx" }]));
    await expect(
      client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 1 }),
    ).rejects.toBeInstanceOf(TransientRpcError);
    expect(ledgerCounter.calls).toEqual([{ outcome: "error" }]);
  });

  it("rejects a non-decimal amount at ingress (controlled error, not a downstream toWei throw)", async () => {
    const bad = { ...LEDGER_RECORD, delta: { ...LEDGER_RECORD.delta, amount: "1,5x" } };
    const { client, ledgerCounter } = make(async () => jsonResponse([bad]));
    await expect(
      client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 1 }),
    ).rejects.toBeInstanceOf(TransientRpcError);
    expect(ledgerCounter.calls).toEqual([{ outcome: "error" }]);
  });

  it("tolerates a window mixing transfer + non-transfer deltas (other types omit transfer fields)", async () => {
    const deposit = { hash: "0xdep", time: 1_700_000_000_000, delta: { type: "deposit", usdc: "5.0" } };
    const { client, ledgerCounter } = make(async () => jsonResponse([deposit, LEDGER_RECORD]));
    const rows = await client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 2 });
    expect(rows).toHaveLength(2); // both kept; the matcher filters bridge-ness downstream
    expect(rows[0]?.delta.type).toBe("deposit");
    expect(rows[0]?.delta.user).toBeUndefined();
    expect(ledgerCounter.calls).toEqual([{ outcome: "ok" }]);
  });

  it("rejects a non-integer time at ingress (would corrupt hlTimestamp / the tie guard)", async () => {
    const bad = { ...LEDGER_RECORD, time: 1.5 };
    const { client, ledgerCounter } = make(async () => jsonResponse([bad]));
    await expect(
      client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 1 }),
    ).rejects.toBeInstanceOf(TransientRpcError);
    expect(ledgerCounter.calls).toEqual([{ outcome: "error" }]);
  });
});

describe("HlInfoClient rate limiting", () => {
  it("acquires from the shared bucket before every HL call (ledger + spotMeta)", async () => {
    const acquire = vi.fn(async () => {});
    const fetchFn: FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { type: string };
      return jsonResponse(body.type === "spotMeta" ? { tokens: [] } : []);
    };
    const client = new HlInfoClient("http://unused/info", {
      ledgerCounter: fakeCounter(),
      fetchFn,
      bucket: { acquire } as unknown as TokenBucket,
    });
    await client.userNonFundingLedgerUpdates({ user: "0xabc", startTime: 0, endTime: 1 });
    await client.spotMeta();
    expect(acquire).toHaveBeenCalledTimes(2);
  });
});

describe("HlInfoClient.spotMeta", () => {
  it("maps HYPE to the explicit address + 18 decimals, others to derived address + protocol scale", async () => {
    const { client } = make(async () =>
      jsonResponse({
        tokens: [
          { name: "HYPE", index: 150, weiDecimals: 8, evmContract: null },
          { name: "PURR", index: 1, weiDecimals: 5, evmContract: { address: "0x9B49C40000000000000000000000000000000001", evm_extra_wei_decimals: 13 } },
          { name: "UNLINKED", index: 7, weiDecimals: 6, evmContract: null },
        ],
      }),
    );
    const tokens = await client.spotMeta();
    // HYPE + the one linked token survive; the unlinked non-HYPE token is dropped.
    expect(tokens).toHaveLength(2);

    const hype = tokens.find((t) => t.name === "HYPE")!;
    expect(hype.systemAddress).toBe(HYPE_SYSTEM_ADDR);
    expect(hype.evmDecimals).toBe(18);
    expect(hype.evmContract).toBeNull();

    const purr = tokens.find((t) => t.name === "PURR")!;
    expect(purr.systemAddress).toBe(deriveSystemAddress(1));
    expect(purr.evmDecimals).toBe(18); // 5 + 13
    expect(purr.evmContract).toBe("0x9b49c40000000000000000000000000000000001"); // lowercased

    expect(tokens.find((t) => t.name === "UNLINKED")).toBeUndefined();
  });

  it("throws TransientRpcError on a malformed payload", async () => {
    const { client } = make(async () => jsonResponse({ wrong: true }));
    await expect(client.spotMeta()).rejects.toBeInstanceOf(TransientRpcError);
  });

  it("maps 429 to RateLimitedError (same error contract as the ledger lookup)", async () => {
    const { client } = make(async () => jsonResponse({}, { status: 429, headers: { "retry-after": "5" } }));
    await expect(client.spotMeta()).rejects.toBeInstanceOf(RateLimitedError);
  });

  it("maps a non-429 HTTP failure to TransientRpcError", async () => {
    const { client } = make(async () => jsonResponse({}, { status: 503 }));
    await expect(client.spotMeta()).rejects.toBeInstanceOf(TransientRpcError);
  });

  it("rejects a malformed evmContract address before it enters the token map", async () => {
    const { client } = make(async () =>
      jsonResponse({ tokens: [{ name: "PURR", index: 1, weiDecimals: 5, evmContract: { address: "0xnothex", evm_extra_wei_decimals: 13 } }] }),
    );
    await expect(client.spotMeta()).rejects.toBeInstanceOf(TransientRpcError);
  });
});
