import { describe, expect, it } from "vitest";

import { ApiError } from "../../src/api/errors.js";
import { parseHashParam, parseTransfersQuery } from "../../src/api/validators.js";

const ADDR = "0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01";
const HASH = `0x${"a".repeat(64)}`;

// Asserts the input is rejected as a 400 INVALID_INPUT (the boundary contract).
function expectRejected(fn: () => unknown): void {
  expect(fn).toThrow(ApiError);
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("INVALID_INPUT");
    expect((err as ApiError).status).toBe(400);
  }
}

describe("parseHashParam", () => {
  it("accepts a 0x-prefixed 32-byte hex hash", () => {
    expect(parseHashParam(HASH)).toBe(HASH);
  });

  it("lowercases the hash", () => {
    expect(parseHashParam(`0x${"A".repeat(64)}`)).toBe(HASH);
  });

  it("rejects wrong length, missing prefix, non-hex, and non-string", () => {
    expectRejected(() => parseHashParam(`0x${"a".repeat(63)}`));
    expectRejected(() => parseHashParam(`0x${"a".repeat(65)}`));
    expectRejected(() => parseHashParam("a".repeat(64)));
    expectRejected(() => parseHashParam(`0x${"a".repeat(63)}z`));
    expectRejected(() => parseHashParam(undefined));
    expectRejected(() => parseHashParam(123));
  });
});

describe("parseTransfersQuery", () => {
  it("returns the address with the default limit and no before", () => {
    expect(parseTransfersQuery({ address: ADDR })).toEqual({ address: ADDR, limit: 50 });
  });

  it("lowercases the address", () => {
    expect(parseTransfersQuery({ address: ADDR.toUpperCase() }).address).toBe(ADDR);
  });

  it("rejects a malformed/missing address", () => {
    expectRejected(() => parseTransfersQuery({ address: `0x${"a".repeat(39)}` }));
    expectRejected(() => parseTransfersQuery({ address: `0x${"z".repeat(40)}` }));
    expectRejected(() => parseTransfersQuery({}));
  });

  it("accepts limit at the inclusive 1..200 bounds", () => {
    expect(parseTransfersQuery({ address: ADDR, limit: "1" }).limit).toBe(1);
    expect(parseTransfersQuery({ address: ADDR, limit: "200" }).limit).toBe(200);
  });

  it("rejects limit out of range, non-integer, or non-numeric", () => {
    expectRejected(() => parseTransfersQuery({ address: ADDR, limit: "0" }));
    expectRejected(() => parseTransfersQuery({ address: ADDR, limit: "201" }));
    expectRejected(() => parseTransfersQuery({ address: ADDR, limit: "1.5" }));
    expectRejected(() => parseTransfersQuery({ address: ADDR, limit: "abc" }));
  });

  it("parses a well-formed before cursor", () => {
    expect(parseTransfersQuery({ address: ADDR, before: "100:5" }).before).toEqual({ block: 100, txIndex: 5 });
  });

  it("rejects a malformed before cursor", () => {
    expectRejected(() => parseTransfersQuery({ address: ADDR, before: "100" }));
    expectRejected(() => parseTransfersQuery({ address: ADDR, before: ":5" }));
    expectRejected(() => parseTransfersQuery({ address: ADDR, before: "100:" }));
    expectRejected(() => parseTransfersQuery({ address: ADDR, before: "abc:def" }));
  });

  it("guards before blockNumber against precision loss past 2^53", () => {
    expectRejected(() => parseTransfersQuery({ address: ADDR, before: "9007199254740993:0" })); // MAX_SAFE_INTEGER + 1
    expect(parseTransfersQuery({ address: ADDR, before: "9007199254740991:0" }).before).toEqual({
      block: 9_007_199_254_740_991,
      txIndex: 0,
    });
  });

  it("caps before txIndex at 100000 (inclusive)", () => {
    expect(parseTransfersQuery({ address: ADDR, before: "1:100000" }).before).toEqual({ block: 1, txIndex: 100_000 });
    expectRejected(() => parseTransfersQuery({ address: ADDR, before: "1:100001" }));
  });
});
