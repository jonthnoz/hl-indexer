// Scale conversions between HL's human-readable decimal strings and
// EVM-side wei (a bigint at protocol scale).

import { BigNumber } from "bignumber.js";

const DECIMAL_STRING_REGEX = /^-?\d+(?:\.\d+)?$/;

/**
 * Convert a human-readable decimal string to wei at the given scale.
 * Returns a `bigint` for bit-exact equality checks downstream.
 *
 * Truncates more-precise inputs (i.e. `toWei("1.123456789", 6)` returns
 * `1123456n`) rather than rounding — matches how the protocol treats
 * over-precise inputs at the mint boundary.
 *
 * Throws on invalid format, NaN, infinity, or negative `decimals`.
 */
export function toWei(value: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new Error(`invalid decimals: ${decimals}`);
  }
  if (!DECIMAL_STRING_REGEX.test(value)) {
    throw new Error(`invalid decimal string: "${value}"`);
  }

  const isNegative = value.startsWith("-");
  const unsigned = isNegative ? value.slice(1) : value;
  const [intPart, fracPartRaw = ""] = unsigned.split(".") as [string, string?];
  const fracPart = (fracPartRaw ?? "").slice(0, decimals).padEnd(decimals, "0");
  const combined = `${intPart}${fracPart}`.replace(/^0+(?=\d)/, "");
  const magnitude = BigInt(combined === "" ? "0" : combined);
  return isNegative ? -magnitude : magnitude;
}

/**
 * Inverse of `toWei` — render a bigint at scale `decimals` as a
 * trimmed decimal string. `formatWei(1234567n, 6) === "1.234567"`,
 * `formatWei(1000000n, 6) === "1"`.
 *
 * Used only at the REST display boundary; never on the comparison path.
 */
export function formatWei(wei: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new Error(`invalid decimals: ${decimals}`);
  }
  const bn = new BigNumber(wei.toString()).shiftedBy(-decimals);
  // toFixed without arg keeps all significant digits; .replace trims trailing
  // zeros after the decimal point but leaves whole numbers alone.
  return bn.toFixed().replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
