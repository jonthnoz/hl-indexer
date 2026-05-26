import { describe, expect, it } from 'vitest';
import { decodeErc20Transfer } from '../../src/domain/calldata.js';

// Golden ERC20 system-tx calldata (block 0x223855d, idx 0): transfer(recipient, amount).
const GOLDEN =
  '0xa9059cbb000000000000000000000000d085372b7139b7e8fdd80240d7ecbde3c01a58c100000000000000000000000000000000000000000000000f35669c2753b57400';

describe('decodeErc20Transfer', () => {
  it('decodes recipient and amount from real transfer calldata', () => {
    const { recipient, amount } = decodeErc20Transfer(GOLDEN);
    expect(recipient).toBe('0xd085372b7139b7e8fdd80240d7ecbde3c01a58c1');
    expect(amount).toBe(BigInt('0x0f35669c2753b57400'));
  });

  it('returns a lowercase recipient', () => {
    expect(decodeErc20Transfer(GOLDEN).recipient).toMatch(/^0x[0-9a-f]{40}$/);
  });

  it('throws on a non-transfer selector', () => {
    expect(() => decodeErc20Transfer('0xdeadbeef' + '00'.repeat(64))).toThrow();
  });

  it('throws on malformed/short input', () => {
    expect(() => decodeErc20Transfer('0xa9059cbb')).toThrow();
  });
});
