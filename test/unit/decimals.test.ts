import { describe, expect, it } from 'vitest';
import { evmDecimals, toEvmWei } from '../../src/domain/decimals.js';
import type { SpotToken } from '../../src/domain/types.js';

const tok = (name: string, weiDecimals: number, extra: number | null): SpotToken => ({
  name,
  index: 1,
  weiDecimals,
  evmContract: extra === null ? null : { address: '0xabc', evm_extra_wei_decimals: extra },
});

const HYPE = tok('HYPE', 8, null);
const UBTC = tok('UBTC', 10, -2);
const USDT0 = tok('USDT0', 8, -2);
const UXPL = tok('UXPL', 6, 12);
const UNLINKED = tok('MEME', 5, null);

describe('evmDecimals', () => {
  it('HYPE is native 18 decimals', () => expect(evmDecimals(HYPE)).toBe(18));
  it('UBTC = 10 + (-2) = 8', () => expect(evmDecimals(UBTC)).toBe(8));
  it('USDT0 = 8 + (-2) = 6', () => expect(evmDecimals(USDT0)).toBe(6));
  it('UXPL = 6 + 12 = 18', () => expect(evmDecimals(UXPL)).toBe(18));
  it('throws for an unlinked non-HYPE token', () => expect(() => evmDecimals(UNLINKED)).toThrow());
});

describe('toEvmWei', () => {
  it('scales HYPE 0.05104899 to 18-decimal wei (golden HYPE bridge amount)', () => {
    expect(toEvmWei(HYPE, '0.05104899')).toBe(51048990000000000n);
  });

  it('scales a large UXPL amount at 18 decimals with no float drift', () => {
    expect(toEvmWei(UXPL, '3325.495671')).toBe(3325495671000000000000n);
  });

  it('scales UBTC at 8 decimals', () => {
    expect(toEvmWei(UBTC, '1.5')).toBe(150000000n);
  });

  it('handles whole numbers', () => {
    expect(toEvmWei(USDT0, '1000')).toBe(1000000000n);
  });

  it('throws (does not silently coerce) for an unlinked token', () => {
    expect(() => toEvmWei(UNLINKED, '1')).toThrow();
  });
});
