import { describe, expect, it } from "vitest";

import { formatWei, toWei } from "../../src/domain/decimals.js";

describe("toWei", () => {
  it("scales integers to wei", () => {
    expect(toWei("1", 6)).toBe(1_000_000n);
    expect(toWei("1000", 18)).toBe(1000n * 10n ** 18n);
  });

  it("scales fractional inputs to wei", () => {
    expect(toWei("1.234567", 6)).toBe(1_234_567n);
    expect(toWei("0.5", 4)).toBe(5000n);
  });

  it("scales the PURR example (weiDecimals=5 + evm_extra=13 → 18)", () => {
    expect(toWei("1.0", 18)).toBe(10n ** 18n);
  });

  it("truncates more-precise inputs rather than rounding", () => {
    // The protocol mints at the declared scale; over-precise inputs lose
    // the extra digits, not round into them.
    expect(toWei("1.123456789", 6)).toBe(1_123_456n);
  });

  it("handles zero", () => {
    expect(toWei("0", 6)).toBe(0n);
    expect(toWei("0.0", 6)).toBe(0n);
  });

  it("handles negative inputs", () => {
    expect(toWei("-1.5", 6)).toBe(-1_500_000n);
  });

  it("pads fractional input shorter than `decimals`", () => {
    expect(toWei("1.23", 6)).toBe(1_230_000n);
  });

  it("rejects malformed strings", () => {
    expect(() => toWei("abc", 6)).toThrow(/invalid decimal string/);
    expect(() => toWei("1.2.3", 6)).toThrow(/invalid decimal string/);
    expect(() => toWei("", 6)).toThrow(/invalid decimal string/);
    expect(() => toWei("1e10", 6)).toThrow(/invalid decimal string/);
  });

  it("rejects negative or non-integer decimals", () => {
    expect(() => toWei("1", -1)).toThrow(/invalid decimals/);
    expect(() => toWei("1", 1.5)).toThrow(/invalid decimals/);
  });
});

describe("formatWei", () => {
  it("renders integer wei correctly", () => {
    expect(formatWei(1_234_567n, 6)).toBe("1.234567");
  });

  it("trims trailing zeros after the decimal point", () => {
    expect(formatWei(1_000_000n, 6)).toBe("1");
    expect(formatWei(1_200_000n, 6)).toBe("1.2");
  });

  it("handles zero", () => {
    expect(formatWei(0n, 6)).toBe("0");
  });

  it("round-trips with toWei", () => {
    const wei = toWei("1.234567", 6);
    expect(formatWei(wei, 6)).toBe("1.234567");
  });
});
