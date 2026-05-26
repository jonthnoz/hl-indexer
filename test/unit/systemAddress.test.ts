import { describe, expect, it } from 'vitest';
import { systemAddressOf } from '../../src/domain/systemAddress.js';
import { HYPE_SYSTEM_ADDRESS } from '../../src/domain/constants.js';
import type { SpotToken } from '../../src/domain/types.js';

const token = (over: Partial<SpotToken>): SpotToken => ({
  name: 'TKN',
  index: 1,
  weiDecimals: 8,
  evmContract: { address: '0xabc', evm_extra_wei_decimals: 0 },
  ...over,
});

describe('systemAddressOf', () => {
  it('returns the native constant for HYPE regardless of index', () => {
    expect(systemAddressOf(token({ name: 'HYPE', index: 150, evmContract: null }))).toBe(
      HYPE_SYSTEM_ADDRESS,
    );
  });

  it('derives 0x20 + big-endian index for a linked token (UXPL index 343 = 0x157)', () => {
    expect(systemAddressOf(token({ name: 'UXPL', index: 343 }))).toBe(
      '0x2000000000000000000000000000000000000157',
    );
  });

  it('zero-pads index 0 (USDC) to a full 20-byte address', () => {
    expect(systemAddressOf(token({ name: 'USDC', index: 0 }))).toBe(
      '0x2000000000000000000000000000000000000000',
    );
  });

  it('is total: computes for an unlinked token too (needs only the index, never throws)', () => {
    expect(systemAddressOf(token({ name: 'MEME', index: 500, evmContract: null }))).toBe(
      '0x20000000000000000000000000000000000001f4',
    );
  });

  it('returns a lowercase 42-char hex address', () => {
    const addr = systemAddressOf(token({ index: 197 }));
    expect(addr).toMatch(/^0x[0-9a-f]{40}$/);
  });
});
