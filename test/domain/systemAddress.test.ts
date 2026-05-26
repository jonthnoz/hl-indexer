import { describe, expect, it } from "vitest";

import {
  deriveSystemAddress,
  HYPE_SYSTEM_ADDR,
  looksLikeSystemAddress,
} from "../../src/domain/systemAddress.js";

describe("deriveSystemAddress", () => {
  it("derives PURR at index 1", () => {
    expect(deriveSystemAddress(1)).toBe("0x2000000000000000000000000000000000000001");
  });

  it("derives UBTC at index 197 (0xc5)", () => {
    expect(deriveSystemAddress(197)).toBe("0x20000000000000000000000000000000000000c5");
  });

  it("derives USDH at index 360 (0x0168)", () => {
    expect(deriveSystemAddress(360)).toBe("0x2000000000000000000000000000000000000168");
  });

  it("rejects negative indices", () => {
    expect(() => deriveSystemAddress(-1)).toThrow(/invalid spot index/);
  });

  it("rejects non-integer indices", () => {
    expect(() => deriveSystemAddress(1.5)).toThrow(/invalid spot index/);
  });
});

describe("HYPE_SYSTEM_ADDR", () => {
  it("is the canonical 0x2222…2222", () => {
    expect(HYPE_SYSTEM_ADDR).toBe("0x2222222222222222222222222222222222222222");
  });

  it("does NOT equal the derived address for index 150", () => {
    // HYPE's index is 150 (0x96). The derived form would be 0x20…0096,
    // but HYPE uses the explicit 0x2222…2222 instead.
    expect(deriveSystemAddress(150)).toBe("0x2000000000000000000000000000000000000096");
    expect(HYPE_SYSTEM_ADDR).not.toBe(deriveSystemAddress(150));
  });
});

describe("looksLikeSystemAddress", () => {
  it("accepts HYPE", () => {
    expect(looksLikeSystemAddress(HYPE_SYSTEM_ADDR)).toBe(true);
  });

  it("accepts derived 0x20…XX form", () => {
    expect(looksLikeSystemAddress(deriveSystemAddress(1))).toBe(true);
    expect(looksLikeSystemAddress(deriveSystemAddress(197))).toBe(true);
  });

  it("rejects regular user addresses", () => {
    expect(looksLikeSystemAddress("0xd03df9c0a0b13e3c92e3aa3a8c7c5e5d1e1f0a01")).toBe(false);
  });

  it("rejects uppercase hex (input is expected lowercased)", () => {
    // UBTC at index 197 (0xc5) — has letters to actually upper-case.
    expect(looksLikeSystemAddress("0x20000000000000000000000000000000000000c5")).toBe(true);
    expect(looksLikeSystemAddress("0x20000000000000000000000000000000000000C5")).toBe(false);
  });

  it("rejects malformed inputs", () => {
    expect(looksLikeSystemAddress("0x20")).toBe(false);
    expect(looksLikeSystemAddress("0x21000000000000000000000000000000000000001")).toBe(false);
    expect(looksLikeSystemAddress("")).toBe(false);
  });
});
