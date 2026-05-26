import { decodeFunctionData, type Hex } from 'viem';
import { ERC20_TRANSFER_SELECTOR } from './constants.js';

const TRANSFER_ABI = [
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ type: 'bool' }],
  },
] as const;

export interface Erc20Transfer {
  recipient: string;
  amount: bigint;
}

/**
 * Decode an ERC20 `transfer(address,uint256)` system-tx calldata into its
 * recipient (lowercased) and amount. Throws if the selector is not `transfer`
 * or the data is malformed — callers only pass calldata already known to be a
 * bridge ERC20 system tx.
 */
export function decodeErc20Transfer(input: string): Erc20Transfer {
  if (!input.toLowerCase().startsWith(ERC20_TRANSFER_SELECTOR)) {
    throw new Error(`Not an ERC20 transfer calldata (selector mismatch): ${input.slice(0, 10)}`);
  }
  const { args } = decodeFunctionData({ abi: TRANSFER_ABI, data: input as Hex });
  const [to, amount] = args as readonly [string, bigint];
  return { recipient: to.toLowerCase(), amount };
}
