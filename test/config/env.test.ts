import { describe, expect, it } from "vitest";

import { loadEnv } from "../../src/config/env.js";

describe("loadEnv", () => {
  it("applies defaults when only MONGO_URI is set", () => {
    const env = loadEnv({ MONGO_URI: "mongodb://m/db" } as NodeJS.ProcessEnv);
    expect(env.MONGO_URI).toBe("mongodb://m/db");
    expect(env.ARCHIVE_RPC_URL).toBe("https://rpc.hyperlend.finance/archive");
    expect(env.OFFICIAL_RPC_URL).toBe("https://rpc.hyperliquid.xyz/evm");
    expect(env.HL_INFO_URL).toBe("https://api.hyperliquid.xyz/info");
    expect(env.API_PORT).toBe(3000);
    expect(env.WORKER_METRICS_PORT).toBe(3001);
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.START_BLOCK).toBeUndefined();
    expect(env.WATCHLIST_ADDRESSES).toHaveLength(4);
  });

  it("throws when MONGO_URI is missing", () => {
    expect(() => loadEnv({} as NodeJS.ProcessEnv)).toThrow(/MONGO_URI/);
  });

  it("rejects a MONGO_URI without a mongodb scheme", () => {
    expect(() => loadEnv({ MONGO_URI: "localhost:27017/db" } as NodeJS.ProcessEnv)).toThrow(/mongodb/);
  });

  it("rejects a mongodb URI with no host", () => {
    expect(() => loadEnv({ MONGO_URI: "mongodb://" } as NodeJS.ProcessEnv)).toThrow(/host/);
  });

  it("coerces numeric ports and START_BLOCK", () => {
    const env = loadEnv({ MONGO_URI: "mongodb://localhost:27017/db", API_PORT: "8080", WORKER_METRICS_PORT: "9090", START_BLOCK: "1234" } as NodeJS.ProcessEnv);
    expect(env.API_PORT).toBe(8080);
    expect(env.WORKER_METRICS_PORT).toBe(9090);
    expect(env.START_BLOCK).toBe(1234);
  });

  it("treats an empty START_BLOCK as unset (not 0)", () => {
    const env = loadEnv({ MONGO_URI: "mongodb://localhost:27017/db", START_BLOCK: "" } as NodeJS.ProcessEnv);
    expect(env.START_BLOCK).toBeUndefined();
  });

  it("parses WATCHLIST_ADDRESSES into a lowercased, trimmed array of valid addresses", () => {
    const a = "0x30d83d444e230f652e2c62cb5697c8dad503987b";
    const b = "0x4F0A01BADAA24F762CEE620883F16C4460C06BE0";
    const env = loadEnv({ MONGO_URI: "mongodb://localhost:27017/db", WATCHLIST_ADDRESSES: ` ${a} , ${b} ,, ` } as NodeJS.ProcessEnv);
    expect(env.WATCHLIST_ADDRESSES).toEqual([a, b.toLowerCase()]);
  });

  it("rejects a malformed EVM address in WATCHLIST_ADDRESSES", () => {
    expect(() => loadEnv({ MONGO_URI: "mongodb://localhost:27017/db", WATCHLIST_ADDRESSES: "0xaabb" } as NodeJS.ProcessEnv)).toThrow(/EVM address/);
  });

  it("rejects an out-of-range port", () => {
    expect(() => loadEnv({ MONGO_URI: "mongodb://localhost:27017/db", API_PORT: "70000" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("rejects an unknown LOG_LEVEL", () => {
    expect(() => loadEnv({ MONGO_URI: "mongodb://localhost:27017/db", LOG_LEVEL: "verbos" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("rejects a non-URL RPC override", () => {
    expect(() => loadEnv({ MONGO_URI: "mongodb://localhost:27017/db", ARCHIVE_RPC_URL: "not-a-url" } as NodeJS.ProcessEnv)).toThrow();
  });
});
