import { keccak256, toRlp, type Hex } from 'viem';
import { HYPE_SYSTEM_ADDRESS } from './constants.js';
import type { HashFields } from './types.js';

/**
 * Minimal big-endian hex for an RLP integer field: `0x` for zero, otherwise the
 * value with no leading zero bytes and an even number of hex digits. (RLP encodes
 * integers as their shortest byte representation; zero is the empty byte string.)
 */
function rlpInt(value: bigint): Hex {
  if (value === 0n) return '0x';
  const hex = value.toString(16);
  return `0x${hex.length % 2 === 0 ? hex : `0${hex}`}`;
}

/**
 * Recompute the **nanoreth-convention** hash of a HyperEVM system transaction —
 * the only hash that resolves via `eth_getTransactionByHash` / explorers.
 *
 * System txs are unsigned, so nanoreth synthesizes a signature:
 *   v = chainId*2 + 36,  r = 1,
 *   s = 1 for native HYPE (from = 0x2222…2222), else s = fromAddress as uint256.
 *
 * hash = keccak256(RLP([nonce, gasPrice, gas, to, value, input, v, r, s])).
 *
 * (The official RPC uses v = chainId*2+35, r = 0, s = 0 — a different, non-
 * addressable hash we read through rather than recompute.)
 */
export function canonicalHash(fields: HashFields, chainId: number): Hex {
  const isHype = fields.from.toLowerCase() === HYPE_SYSTEM_ADDRESS;
  const v = BigInt(chainId) * 2n + 36n;
  const r = 1n;
  const s = isHype ? 1n : BigInt(fields.from);

  const encoded = toRlp([
    rlpInt(fields.nonce),
    rlpInt(fields.gasPrice),
    rlpInt(fields.gas),
    fields.to as Hex, // 20-byte address — leading zeros preserved (not an integer)
    rlpInt(fields.value),
    fields.input as Hex,
    rlpInt(v),
    rlpInt(r),
    rlpInt(s),
  ]);
  return keccak256(encoded);
}
