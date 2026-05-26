import { describe, expect, it } from "vitest";

import { HlInfoClient, type FetchFn } from "../../src/clients/hlInfoClient.js";
import type { OutcomeCounter } from "../../src/clients/archiveClient.js";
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
});

describe("HlInfoClient.spotMeta", () => {
  it("maps HYPE to the explicit address + 18 decimals, others to derived address + protocol scale", async () => {
    const { client } = make(async () =>
      jsonResponse({
        tokens: [
          { name: "HYPE", index: 150, weiDecimals: 8, evmContract: null },
          { name: "PURR", index: 1, weiDecimals: 5, evmContract: { address: "0x9B49C4", evm_extra_wei_decimals: 13 } },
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
    expect(purr.evmContract).toBe("0x9b49c4"); // lowercased

    expect(tokens.find((t) => t.name === "UNLINKED")).toBeUndefined();
  });

  it("throws TransientRpcError on a malformed payload", async () => {
    const { client } = make(async () => jsonResponse({ wrong: true }));
    await expect(client.spotMeta()).rejects.toBeInstanceOf(TransientRpcError);
  });
});
