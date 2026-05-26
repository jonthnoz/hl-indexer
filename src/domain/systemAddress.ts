// Derivation of per-token HyperEVM system addresses.
//
// Pattern: byte 0 = 0x20, bytes 1-19 = big-endian token index, zero-padded.
// Example: spot index 1 (PURR) → 0x2000000000000000000000000000000000000001.
// HYPE is the sole exception — its system address is 0x2222…2222, not the
// derived 0x20…0096 you'd compute from its index 150.

export const HYPE_SYSTEM_ADDR = "0x2222222222222222222222222222222222222222";

const SYSTEM_ADDR_PREFIX = "0x20";
const ADDR_HEX_BODY_LENGTH = 38; // 19 bytes after the 0x20 prefix
const STRUCTURAL_REGEX = /^0x(2222222222222222222222222222222222222222|20[0-9a-f]{38})$/;
const MAX_INDEX = 2 ** 152 - 1; // 19 bytes fit any plausible spot index

/**
 * Derive the system address for a given spot index. Throws on negative,
 * non-integer, or too-large indices — these are programming bugs, not
 * runtime conditions.
 */
export function deriveSystemAddress(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > MAX_INDEX) {
    throw new Error(`invalid spot index for system-address derivation: ${index}`);
  }
  const hex = index.toString(16).padStart(ADDR_HEX_BODY_LENGTH, "0");
  return `${SYSTEM_ADDR_PREFIX}${hex}`;
}

/**
 * Cheap structural check used by the cache-miss path: does the address
 * look like a system address (HYPE or a derived `0x20…XX`)? Doesn't
 * confirm it's actually a known token — that's a token-map membership
 * test the caller does separately.
 *
 * Input is expected lowercased (40 hex chars after `0x`).
 */
export function looksLikeSystemAddress(addr: string): boolean {
  return STRUCTURAL_REGEX.test(addr);
}
