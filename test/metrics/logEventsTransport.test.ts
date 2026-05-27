import { describe, expect, it, vi } from "vitest";

import { LogEventsTransport } from "../../src/metrics/logEventsTransport.js";

describe("LogEventsTransport", () => {
  it("increments the injected counter per level and calls next()", () => {
    const counter = { inc: vi.fn() };
    const t = new LogEventsTransport(counter);
    const next = vi.fn();

    t.log({ level: "warn" }, next);
    t.log({ level: "error" }, next);

    expect(counter.inc).toHaveBeenCalledWith({ level: "warn" });
    expect(counter.inc).toHaveBeenCalledWith({ level: "error" });
    expect(next).toHaveBeenCalledTimes(2);
  });
});
