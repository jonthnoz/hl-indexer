import { describe, expect, it } from "vitest";

import {
  classifyArchiveError,
  classifyHlError,
  parseRetryAfter,
} from "../../src/clients/classify.js";
import { RateLimitedError, TransientRpcError } from "../../src/domain/types.js";

const NOW = 1_000_000_000_000;

describe("parseRetryAfter", () => {
  it("parses delta-seconds", () => {
    expect(parseRetryAfter("30", NOW)?.getTime()).toBe(NOW + 30_000);
  });

  it("parses an HTTP-date", () => {
    const future = new Date(NOW + 45_000).toUTCString();
    expect(parseRetryAfter(future, NOW)?.getTime()).toBe(Math.floor((NOW + 45_000) / 1000) * 1000);
  });

  it("caps at the max wait", () => {
    expect(parseRetryAfter("99999", NOW)?.getTime()).toBe(NOW + 300_000);
  });

  it("returns null for absent / empty / garbage / past", () => {
    expect(parseRetryAfter(undefined, NOW)).toBeNull();
    expect(parseRetryAfter(null, NOW)).toBeNull();
    expect(parseRetryAfter("", NOW)).toBeNull();
    expect(parseRetryAfter("soon", NOW)).toBeNull();
    expect(parseRetryAfter(new Date(NOW - 10_000).toUTCString(), NOW)).toBeNull();
  });
});

describe("classifyArchiveError", () => {
  it("treats HTTP 429 as rate-limited with parsed Retry-After", () => {
    const err = { status: 429, headers: new Headers({ "retry-after": "30" }) };
    const c = classifyArchiveError(err, NOW);
    expect(c.outcome).toBe("rate_limited");
    expect(c.thrown).toBeInstanceOf(RateLimitedError);
    expect((c.thrown as RateLimitedError).retryAt?.getTime()).toBe(NOW + 30_000);
  });

  it("treats JSON-RPC -32005 as rate-limited with null retryAt", () => {
    const c = classifyArchiveError({ code: -32005 }, NOW);
    expect(c.outcome).toBe("rate_limited");
    expect((c.thrown as RateLimitedError).retryAt).toBeNull();
  });

  it("finds the rate-limit code nested in a cause chain", () => {
    const c = classifyArchiveError({ message: "wrap", cause: { code: -32005 } }, NOW);
    expect(c.outcome).toBe("rate_limited");
  });

  it("treats other failures as transient", () => {
    expect(classifyArchiveError({ status: 500 }, NOW).outcome).toBe("error");
    expect(classifyArchiveError(new Error("socket hang up"), NOW).thrown).toBeInstanceOf(
      TransientRpcError,
    );
  });
});

describe("classifyHlError", () => {
  it("treats HTTP 429 as rate-limited", () => {
    const c = classifyHlError({ status: 429, headers: new Headers({ "retry-after": "5" }) }, NOW);
    expect(c.outcome).toBe("rate_limited");
    expect((c.thrown as RateLimitedError).retryAt?.getTime()).toBe(NOW + 5_000);
  });

  it("treats other failures as transient", () => {
    expect(classifyHlError({ status: 503 }, NOW).outcome).toBe("error");
    expect(classifyHlError(new Error("aborted"), NOW).thrown).toBeInstanceOf(TransientRpcError);
  });
});
