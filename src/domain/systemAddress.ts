import { HYPE_NAME, HYPE_SYSTEM_ADDRESS } from './constants.js';
import type { SpotToken } from './types.js';

/**
 * The HyperCore system address a spot token bridges through.
 *
 * - HYPE is special-cased to its native address (NOT the `0x20 + index` scheme).
 * - Every other token derives from its index: `0x20` as the leading byte,
 *   followed by the token index big-endian, zero-padded to a 20-byte address.
 *
 * This needs only the token index, so it works for linked AND unlinked
 * tokens and never throws — keeping bridge detection a pure boolean.
 */
export function systemAddressOf(token: SpotToken): string {
  if (token.name === HYPE_NAME) {
    return HYPE_SYSTEM_ADDRESS;
  }
  // 20-byte address = 40 hex chars; leading byte is 0x20, remaining 19 bytes hold the index.
  const indexHex = token.index.toString(16).padStart(38, '0');
  return `0x20${indexHex}`;
}
