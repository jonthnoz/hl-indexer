import { describe, expect, it, vi } from "vitest";

import type { ArchiveClient } from "../../src/clients/archiveClient.js";
import type { HlInfoClient } from "../../src/clients/hlInfoClient.js";
import type { Logger } from "../../src/logger.js";
import { TokenMap } from "../../src/services/tokenMap.js";
import { HYPE_SYSTEM_ADDR, deriveSystemAddress } from "../../src/domain/systemAddress.js";
import type { TokenMeta } from "../../src/domain/types.js";

function recordingLogger(): Logger & { warns: string[]; infos: string[] } {
  const warns: string[] = [];
  const infos: string[] = [];
  return {
    warns,
    infos,
    warn: (m) => warns.push(m),
    info: (m) => infos.push(m),
    error: () => {},
  };
}

function meta(over: Partial<TokenMeta> & { index: number }): TokenMeta {
  return {
    name: `T${over.index}`,
    systemAddress: deriveSystemAddress(over.index),
    evmContract: `0x${over.index.toString(16).padStart(40, "0")}`,
    evmDecimals: 18,
    ...over,
  };
}

function fakeHlInfo(spotMeta: () => Promise<TokenMeta[]>): HlInfoClient {
  return { spotMeta } as unknown as HlInfoClient;
}

function fakeArchive(getErc20Decimals: (c: string) => Promise<number>): ArchiveClient {
  return { getErc20Decimals } as unknown as ArchiveClient;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("TokenMap.loadInitial", () => {
  it("populates the map and answers lookups by lowercased address", async () => {
    const tokens = [
      { name: "HYPE", index: 150, systemAddress: HYPE_SYSTEM_ADDR, evmContract: null, evmDecimals: 18 },
      meta({ index: 1, name: "PURR" }),
    ];
    const tm = new TokenMap(
      fakeHlInfo(async () => tokens),
      fakeArchive(async () => 18),
      recordingLogger(),
    );
    await tm.loadInitial();
    expect(tm.has(HYPE_SYSTEM_ADDR)).toBe(true);
    expect(tm.get(deriveSystemAddress(1))?.name).toBe("PURR");
    expect([...tm.knownSystemAddresses()]).toHaveLength(2);
    expect(tm.refreshedAt).toBeInstanceOf(Date);
  });

  it("normalizes mixed-case metadata addresses at the boundary", async () => {
    const mixedSys = deriveSystemAddress(1).toUpperCase().replace("0X", "0x");
    const mixedContract = "0x9B498C3C8A0B8CD8BA1D9851D40D186F1872B44E";
    const tm = new TokenMap(
      fakeHlInfo(async () => [
        { name: "PURR", index: 1, systemAddress: mixedSys, evmContract: mixedContract, evmDecimals: 6 },
      ]),
      fakeArchive(async () => 6),
      recordingLogger(),
    );
    await tm.loadInitial();
    // keyed lowercased; lookup with the canonical lowercase address resolves
    expect(tm.has(deriveSystemAddress(1))).toBe(true);
    expect(tm.get(deriveSystemAddress(1))?.evmContract).toBe(mixedContract.toLowerCase());
  });

  it("throws on spotMeta failure (boot-fatal)", async () => {
    const tm = new TokenMap(
      fakeHlInfo(async () => {
        throw new Error("spotMeta down");
      }),
      fakeArchive(async () => 18),
      recordingLogger(),
    );
    await expect(tm.loadInitial()).rejects.toThrow(/spotMeta down/);
  });

  it("bounds the decimals() fan-out to 10 concurrent", async () => {
    const tokens = Array.from({ length: 25 }, (_, i) => meta({ index: i + 1 }));
    let inFlight = 0;
    let maxInFlight = 0;
    const tm = new TokenMap(
      fakeHlInfo(async () => tokens),
      fakeArchive(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await tick();
        inFlight -= 1;
        return 18;
      }),
      recordingLogger(),
    );
    await tm.loadInitial();
    expect(maxInFlight).toBeLessThanOrEqual(10);
    expect(maxInFlight).toBeGreaterThan(1); // genuinely concurrent within a chunk
  });

  it("warns when on-chain decimals() diverges from the protocol scale", async () => {
    const log = recordingLogger();
    const tm = new TokenMap(
      fakeHlInfo(async () => [meta({ index: 1, evmDecimals: 18 })]),
      fakeArchive(async () => 20), // diverges
      log,
    );
    await tm.loadInitial();
    expect(log.warns.some((m) => m.includes("diverges"))).toBe(true);
    // hot-path scale is unaffected — diagnostic only
    expect(tm.get(deriveSystemAddress(1))?.evmDecimals).toBe(18);
    expect(tm.get(deriveSystemAddress(1))?.erc20Decimals).toBe(20);
  });

  it("keeps the token in the map and warns when decimals() reverts", async () => {
    const log = recordingLogger();
    const tm = new TokenMap(
      fakeHlInfo(async () => [meta({ index: 1, name: "PURR" })]),
      fakeArchive(async () => {
        throw new Error("execution reverted");
      }),
      log,
    );
    await tm.loadInitial();
    expect(tm.get(deriveSystemAddress(1))?.name).toBe("PURR");
    expect(tm.get(deriveSystemAddress(1))?.erc20Decimals).toBeUndefined();
    expect(log.warns.some((m) => m.includes("decimals()"))).toBe(true);
  });
});

describe("TokenMap.refresh", () => {
  it("keeps the previous snapshot and warns on spotMeta failure", async () => {
    let fail = false;
    const tm = new TokenMap(
      fakeHlInfo(async () => {
        if (fail) throw new Error("spotMeta blip");
        return [meta({ index: 1, name: "PURR" })];
      }),
      fakeArchive(async () => 18),
      recordingLogger(),
    );
    await tm.loadInitial();
    fail = true;
    expect(await tm.refresh()).toBe(false);
    expect(tm.get(deriveSystemAddress(1))?.name).toBe("PURR"); // unchanged
  });

  it("only fetches decimals() for newly-seen contracts", async () => {
    const fetchSpy = vi.fn(async () => 18);
    let tokens = [meta({ index: 1 })];
    const tm = new TokenMap(
      fakeHlInfo(async () => tokens),
      fakeArchive(fetchSpy),
      recordingLogger(),
    );
    await tm.loadInitial(); // fetches index 1
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    tokens = [meta({ index: 1 }), meta({ index: 2 })];
    await tm.refresh(); // only index 2 is new
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
