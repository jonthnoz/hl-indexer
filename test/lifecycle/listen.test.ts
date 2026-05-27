import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { listenOrThrow } from "../../src/lifecycle/listen.js";

const servers: Server[] = [];
const track = (s: Server): Server => {
  servers.push(s);
  return s;
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe("listenOrThrow", () => {
  it("resolves once listening and removes its error listener (no swallowing a later error)", async () => {
    const server = track(createServer());
    server.listen(0);
    await expect(listenOrThrow(server)).resolves.toBeUndefined();
    // The startup error listener is gone, so a later runtime 'error' isn't swallowed.
    expect(server.listenerCount("error")).toBe(0);
  });

  it("rejects on a bind error (EADDRINUSE)", async () => {
    const first = track(createServer());
    first.listen(0);
    await listenOrThrow(first);
    const port = (first.address() as AddressInfo).port;

    const second = track(createServer());
    second.listen(port); // same port → EADDRINUSE
    await expect(listenOrThrow(second)).rejects.toMatchObject({ code: "EADDRINUSE" });
  });
});
