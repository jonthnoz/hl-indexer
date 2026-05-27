import { beforeEach, describe, expect, it, vi } from "vitest";

// The tick's collaborators are static imports (they hit Mongo / the transfers
// collection); mock them so the test pins only the tick's own branch logic.
vi.mock("../../src/repositories/workerHealth.js", () => ({ bumpTokenRefresh: vi.fn(async () => {}) }));
vi.mock("../../src/services/recovery.js", () => ({ recoverUnknownSystemAddresses: vi.fn(async () => ({ promoted: 0, reclassified: 0 })) }));

import { bumpTokenRefresh } from "../../src/repositories/workerHealth.js";
import { recoverUnknownSystemAddresses } from "../../src/services/recovery.js";
import { tokenRefreshTick, type RefreshableTokenMap } from "../../src/services/tokenRefreshLoop.js";

const silent = { info: () => {}, warn: () => {}, error: () => {} } as never;
const mapWith = (ok: boolean): RefreshableTokenMap =>
  ({ get: () => undefined, has: () => false, refresh: async () => ok }) as unknown as RefreshableTokenMap;

beforeEach(() => vi.clearAllMocks());

describe("tokenRefreshTick", () => {
  it("on success: stamps heartbeat + refresh time, then runs the recovery sweep", async () => {
    await tokenRefreshTick(mapWith(true), silent);
    expect(bumpTokenRefresh).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(bumpTokenRefresh).mock.calls[0]![0] as Record<string, unknown>;
    expect(arg).toHaveProperty("heartbeatAt");
    expect(arg).toHaveProperty("tokenMapRefreshedAt");
    expect(recoverUnknownSystemAddresses).toHaveBeenCalledTimes(1);
  });

  it("on failure: bumps the heartbeat only and skips the recovery sweep", async () => {
    await tokenRefreshTick(mapWith(false), silent);
    const arg = vi.mocked(bumpTokenRefresh).mock.calls[0]![0] as Record<string, unknown>;
    expect(arg).toHaveProperty("heartbeatAt");
    expect(arg).not.toHaveProperty("tokenMapRefreshedAt");
    expect(recoverUnknownSystemAddresses).not.toHaveBeenCalled();
  });
});
