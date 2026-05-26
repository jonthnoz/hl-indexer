import { parseUnits } from 'viem';
import { HYPE_NAME } from './constants.js';
import type { SpotToken } from './types.js';

/** EVM decimals on HyperEVM for native HYPE (the gas token uses 18). */
const HYPE_EVM_DECIMALS = 18;

/**
 * The number of decimals the token uses on HyperEVM.
 *  - HYPE: native 18.
 *  - Linked ERC20: `weiDecimals + evm_extra_wei_decimals`.
 *  - Unlinked: throws (no EVM representation exists).
 *
 * Unreachable for unlinked tokens in practice: bridge detection (`isInScopeBridge`)
 * already filters them out via `isBridgeable`. The throw is a defensive guard.
 */
export function evmDecimals(token: SpotToken): number {
  if (token.name === HYPE_NAME) {
    return HYPE_EVM_DECIMALS;
  }
  if (token.evmContract === null) {
    throw new Error(`Token ${token.name} (index ${token.index}) is unlinked — no EVM decimals`);
  }
  return token.weiDecimals + token.evmContract.evm_extra_wei_decimals;
}

/**
 * Convert a human-readable decimal amount (e.g. "0.05104899") to EVM wei (BigInt)
 * at the token's EVM decimals. Uses string-based parsing — no float arithmetic.
 */
export function toEvmWei(token: SpotToken, amount: string): bigint {
  return parseUnits(amount, evmDecimals(token));
}
