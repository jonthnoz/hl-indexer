import { describe, expect, it } from 'vitest';
import { isBridgeable, isInScopeBridge } from '../../src/domain/bridge.js';
import { systemAddressOf } from '../../src/domain/systemAddress.js';
import { HYPE_SYSTEM_ADDRESS } from '../../src/domain/constants.js';
import type { LedgerDelta, SpotToken } from '../../src/domain/types.js';

const HYPE: SpotToken = { name: 'HYPE', index: 150, weiDecimals: 8, evmContract: null };
const UXPL: SpotToken = {
  name: 'UXPL',
  index: 343,
  weiDecimals: 6,
  evmContract: { address: '0x33af', evm_extra_wei_decimals: 12 },
};
const UNLINKED: SpotToken = { name: 'MEME', index: 500, weiDecimals: 5, evmContract: null };

const sendTo = (
  token: SpotToken,
  destination: string,
  over: Partial<LedgerDelta> = {},
): LedgerDelta => ({
  type: 'send',
  token: token.name,
  amount: '1',
  sourceDex: 'spot',
  destinationDex: 'spot',
  user: '0xuser',
  destination,
  ...over,
});

describe('isBridgeable', () => {
  it('true for HYPE (native)', () => expect(isBridgeable(HYPE)).toBe(true));
  it('true for an EVM-linked token', () => expect(isBridgeable(UXPL)).toBe(true));
  it('false for an unlinked non-HYPE token', () => expect(isBridgeable(UNLINKED)).toBe(false));
});

describe('isInScopeBridge', () => {
  it('accepts a HYPE send/spot/spot to the HYPE system address', () => {
    expect(isInScopeBridge(sendTo(HYPE, HYPE_SYSTEM_ADDRESS), HYPE)).toBe(true);
  });

  it('accepts a linked-token send/spot/spot to its system address', () => {
    expect(isInScopeBridge(sendTo(UXPL, systemAddressOf(UXPL)), UXPL)).toBe(true);
  });

  it('rejects a spotTransfer (legacy action, not sendAsset) even to a system address', () => {
    expect(
      isInScopeBridge(sendTo(UXPL, systemAddressOf(UXPL), { type: 'spotTransfer' }), UXPL),
    ).toBe(false);
  });

  it('rejects a perp-sourced send (sourceDex "") to a system address', () => {
    expect(isInScopeBridge(sendTo(UXPL, systemAddressOf(UXPL), { sourceDex: '' }), UXPL)).toBe(
      false,
    );
  });

  it('rejects when destinationDex is not spot', () => {
    expect(isInScopeBridge(sendTo(UXPL, systemAddressOf(UXPL), { destinationDex: '' }), UXPL)).toBe(
      false,
    );
  });

  it('rejects a send to a normal wallet that merely starts with 0x20', () => {
    expect(isInScopeBridge(sendTo(UXPL, '0x20abcabcabcabcabcabcabcabcabcabcabcabcab'), UXPL)).toBe(
      false,
    );
  });

  it('rejects an unlinked token even if it is sent to its computed system address', () => {
    expect(isInScopeBridge(sendTo(UNLINKED, systemAddressOf(UNLINKED)), UNLINKED)).toBe(false);
  });

  it('matches destination case-insensitively', () => {
    const upper = HYPE_SYSTEM_ADDRESS.toUpperCase().replace('0X', '0x');
    expect(isInScopeBridge(sendTo(HYPE, upper), HYPE)).toBe(true);
  });
});
