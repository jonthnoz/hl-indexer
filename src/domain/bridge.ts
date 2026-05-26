import { HYPE_NAME } from './constants.js';
import { systemAddressOf } from './systemAddress.js';
import type { LedgerDelta, SpotToken } from './types.js';

/**
 * Whether a token can be bridged to HyperEVM: HYPE (native) or any EVM-linked
 * spot token. Unlinked tokens (no `evmContract`, not HYPE) cannot bridge.
 *
 * Used as a guard in `isInScopeBridge` so detection never reaches the
 * conversion path (`toEvmWei`) that throws on unlinked tokens.
 */
export function isBridgeable(token: SpotToken): boolean {
  return token.name === HYPE_NAME || token.evmContract !== null;
}

/**
 * Whether a ledger delta is an in-scope HyperCore→HyperEVM bridge: a
 * `sendAsset` action where both `sourceDex` and `destinationDex` are spot.
 *
 * All four conditions are required (each verified necessary against live data):
 *  1. `type === "send"`        — the read-API form of `sendAsset` (excludes legacy `spotTransfer`).
 *  2. both dexes are `"spot"`  — excludes perp-sourced sends (sourceDex "") to system addresses.
 *  3. `isBridgeable(token)`     — excludes unlinked tokens without touching the throwing path.
 *  4. destination is the token's system address — excludes ordinary sends to user wallets.
 *
 * `token` is the resolved `SpotToken` for `delta.token` (caller looks it up).
 */
export function isInScopeBridge(delta: LedgerDelta, token: SpotToken): boolean {
  return (
    delta.type === 'send' &&
    delta.sourceDex === 'spot' &&
    delta.destinationDex === 'spot' &&
    isBridgeable(token) &&
    delta.destination?.toLowerCase() === systemAddressOf(token)
  );
}
