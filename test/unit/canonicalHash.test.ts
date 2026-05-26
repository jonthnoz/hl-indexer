import { describe, expect, it } from 'vitest';
import { canonicalHash } from '../../src/domain/canonicalHash.js';
import { HYPEREVM_CHAIN_ID } from '../../src/domain/constants.js';
import type { HashFields } from '../../src/domain/types.js';

// Golden vectors captured from live RPCs (chainId 999). Each is the nanoreth-
// convention (addressable) hash, which differs from the official hash only in v/r/s.

// ERC20 system tx — block 0x223855d idx 0. Nanoreth s = fromAddress.
const ERC20: HashFields = {
  nonce: 0x129abn,
  gasPrice: 0n,
  gas: 0x30d40n,
  to: '0x000000000000780555bd0bca3791f89f9542c2d6',
  value: 0n,
  input:
    '0xa9059cbb000000000000000000000000d085372b7139b7e8fdd80240d7ecbde3c01a58c100000000000000000000000000000000000000000000000f35669c2753b57400',
  from: '0x200000000000000000000000000000000000007c',
};
const ERC20_NANORETH = '0xcfda6bfd67da6a760b620c237bc39944082608466800ceedaa9ed867090f2fea';

// Native-HYPE system tx — block 0x1c8be88 idx 0. Nanoreth s = 1 (NOT fromAddress).
const HYPE: HashFields = {
  nonce: 0xddfa3n,
  gasPrice: 0n,
  gas: 0x7530n,
  to: '0x30d83d444e230f652e2c62cb5697c8dad503987b',
  value: 0xb55cc93317ac00n,
  input: '0x',
  from: '0x2222222222222222222222222222222222222222',
};
const HYPE_NANORETH = '0x692862366d663ac9e15068f6500930fd96201b84c42151d5aa80ec0238642396';

describe('canonicalHash (nanoreth convention)', () => {
  it('reproduces the ERC20 golden hash (s = fromAddress)', () => {
    expect(canonicalHash(ERC20, HYPEREVM_CHAIN_ID)).toBe(ERC20_NANORETH);
  });

  it('reproduces the HYPE golden hash (s = 1 for the native system address)', () => {
    expect(canonicalHash(HYPE, HYPEREVM_CHAIN_ID)).toBe(HYPE_NANORETH);
  });

  it('the s-branch matters: the same fields with a non-native `from` (s=fromAddress) differ', () => {
    // HYPE uses s=1; a non-0x2222 sender takes the s=fromAddress branch → different hash.
    const nonNative = { ...HYPE, from: '0x2000000000000000000000000000000000000abc' };
    expect(canonicalHash(nonNative, HYPEREVM_CHAIN_ID)).not.toBe(HYPE_NANORETH);
  });

  it('the v depends on chainId: a different chainId yields a different hash', () => {
    expect(canonicalHash(HYPE, 1)).not.toBe(HYPE_NANORETH);
  });
});
