// Recompute the "official-RPC convention" hash for a system tx from its
// archive-RPC payload.
//
// HyperEVM system txs ship with a synthetic signature that two different
// nodes (archive vs official) encode differently:
//
//   Archive  (HyperLend / explorer): r = 0x1, s = from-as-uint256, v = chainId*2+36
//   Official (rpc.hyperliquid.xyz):  r = 0x0, s = 0x0,             v = chainId*2+35
//
// The non-signature payload (nonce, gasPrice, gas, to, value, input) is
// byte-identical between sources. So given an archive tx we can recompute
// the official-convention hash by substituting (r=0, s=0, v=chainId*2+35)
// into the legacy-tx RLP envelope and re-keccaking.
//
// Verified against block 35,658,750 tx 0: archive hash 0x02865d73…05ad3ce
// → official hash 0x38f5e4cb…62f35ff.

import { keccak256, toRlp, type Hex } from "viem";
import type { RawEvmTx } from "./types.js";

/** Convert a bigint to RLP-canonical hex: 0 → "0x", otherwise minimal big-endian. */
function bigintToRlpHex(n: bigint): Hex {
  if (n < 0n) throw new Error(`bigintToRlpHex: negative value ${n}`);
  if (n === 0n) return "0x";
  let h = n.toString(16);
  if (h.length % 2 === 1) h = `0${h}`;
  return `0x${h}` as Hex;
}

function hexToBigInt(hex: string): bigint {
  return hex === "0x" || hex === "0x0" ? 0n : BigInt(hex);
}

function toRlpAddress(to: string | null): Hex {
  if (to === null) return "0x";
  const normalised = to.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(normalised)) {
    throw new Error(`invalid address for RLP: ${to}`);
  }
  return normalised as Hex;
}

function toRlpInputData(input: string): Hex {
  if (!/^0x([0-9a-f]{2})*$/i.test(input)) {
    throw new Error(`invalid input hex for RLP: ${input}`);
  }
  return input.toLowerCase() as Hex;
}

/**
 * Recompute the official-RPC-convention hash from an archive-RPC payload.
 *
 * Pure: one RLP encode + one keccak256, no I/O. Safe to call on every
 * classified system tx.
 */
export function recomputeOfficialHash(tx: RawEvmTx, chainId: number): string {
  if (!Number.isInteger(chainId) || chainId < 1) {
    throw new Error(`invalid chainId: ${chainId}`);
  }

  const officialV = BigInt(chainId) * 2n + 35n;
  const fields: Hex[] = [
    bigintToRlpHex(hexToBigInt(tx.nonce)),
    bigintToRlpHex(hexToBigInt(tx.gasPrice)),
    bigintToRlpHex(hexToBigInt(tx.gas)),
    toRlpAddress(tx.to),
    bigintToRlpHex(hexToBigInt(tx.value)),
    toRlpInputData(tx.input),
    bigintToRlpHex(officialV),
    "0x", // r = 0
    "0x", // s = 0
  ];

  return keccak256(toRlp(fields));
}
