import { describe, expect, it } from 'vitest';
import { encodeFunctionData, type Hex } from 'viem';
import { matchPendingToSystemTxs, type PendingMatchInput } from '../../src/domain/matcher.js';
import { HYPE_SYSTEM_ADDRESS } from '../../src/domain/constants.js';
import type { SystemTx } from '../../src/domain/types.js';

const ERC20_SYS = '0x200000000000000000000000000000000000007c';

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

const baseTx = (over: Partial<SystemTx>): SystemTx => ({
  blockNumber: 1,
  txIndex: 0,
  from: HYPE_SYSTEM_ADDRESS,
  to: '0xrecipient',
  value: 0n,
  input: '0x',
  gasPrice: 0n,
  nonce: 1n,
  gas: 30000n,
  nanorethHash: '0xhash',
  officialHash: null,
  source: 'system_txs', // irrelevant to the matcher; required by the type
  ...over,
});

const nativeTx = (recipient: string, amount: bigint, over: Partial<SystemTx> = {}): SystemTx =>
  baseTx({ from: HYPE_SYSTEM_ADDRESS, to: recipient, value: amount, input: '0x', ...over });

const erc20Tx = (
  contract: string,
  recipient: string,
  amount: bigint,
  over: Partial<SystemTx> = {},
): SystemTx =>
  baseTx({
    from: ERC20_SYS,
    to: contract,
    value: 0n,
    input: encodeFunctionData({
      abi: TRANSFER_ABI,
      functionName: 'transfer',
      args: [recipient as Hex, amount],
    }),
    ...over,
  });

// Default pending expects the native HYPE sender + a wide window covering the default block 1.
const pending = (over: Partial<PendingMatchInput>): PendingMatchInput => ({
  hlTxHash: '0xhl1',
  hlTime: 100,
  recipient: '0xaaa',
  assetKey: 'native',
  amountWei: 1000n,
  expectedFrom: HYPE_SYSTEM_ADDRESS,
  fromBlock: 0,
  toBlock: 1_000_000,
  ...over,
});

describe('matchPendingToSystemTxs', () => {
  it('matches one native HYPE pending to its system tx (unambiguous)', () => {
    const p = pending({ recipient: '0xaaa', assetKey: 'native', amountWei: 500n });
    const tx = nativeTx('0xaaa', 500n, { nanorethHash: '0xnat' });
    expect(matchPendingToSystemTxs([p], [tx])).toEqual([
      { hlTxHash: '0xhl1', systemTx: tx, ambiguousMatch: false },
    ]);
  });

  it('matches an ERC20 pending via decoded transfer calldata', () => {
    const contract = '0x33af3c2540ba72054e044efe504867b39ae421f5';
    const recipient = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const p = pending({ recipient, assetKey: contract, amountWei: 777n, expectedFrom: ERC20_SYS });
    const tx = erc20Tx(contract, recipient, 777n, { nanorethHash: '0xerc' });
    const out = matchPendingToSystemTxs([p], [tx]);
    expect(out).toHaveLength(1);
    expect(out[0]!.systemTx.nanorethHash).toBe('0xerc');
    expect(out[0]!.ambiguousMatch).toBe(false);
  });

  it('does not match when the amount differs', () => {
    const p = pending({ recipient: '0xaaa', assetKey: 'native', amountWei: 500n });
    expect(matchPendingToSystemTxs([p], [nativeTx('0xaaa', 499n)])).toEqual([]);
  });

  it('rejects a native tx whose from ≠ expectedFrom (wrong system sender)', () => {
    const p = pending({ recipient: '0xaaa', assetKey: 'native', amountWei: 500n });
    const wrong = nativeTx('0xaaa', 500n, { from: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
    expect(matchPendingToSystemTxs([p], [wrong])).toEqual([]);
  });

  it('rejects an ERC20 tx whose from is a different token system address', () => {
    const contract = '0x33af3c2540ba72054e044efe504867b39ae421f5';
    const recipient = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const p = pending({ recipient, assetKey: contract, amountWei: 777n, expectedFrom: ERC20_SYS });
    const wrong = erc20Tx(contract, recipient, 777n, {
      from: '0x2000000000000000000000000000000000000999',
    });
    expect(matchPendingToSystemTxs([p], [wrong])).toEqual([]);
  });

  it('scopes candidates per window: same-key records in disjoint windows match their own tx', () => {
    const a = pending({ hlTxHash: '0xA', hlTime: 100, amountWei: 5n, fromBlock: 10, toBlock: 20 });
    const b = pending({ hlTxHash: '0xB', hlTime: 200, amountWei: 5n, fromBlock: 40, toBlock: 50 });
    const txA = nativeTx('0xaaa', 5n, { blockNumber: 15, nanorethHash: '0xA_tx' });
    const txB = nativeTx('0xaaa', 5n, { blockNumber: 45, nanorethHash: '0xB_tx' });
    const out = matchPendingToSystemTxs([a, b], [txB, txA]); // unsorted input
    expect(out).toEqual([
      { hlTxHash: '0xA', systemTx: txA, ambiguousMatch: false },
      { hlTxHash: '0xB', systemTx: txB, ambiguousMatch: false },
    ]);
  });

  it('collision: 2 identical pending in one window, 2 txs → ordered, both flagged ambiguous', () => {
    const a = pending({ hlTxHash: '0xhlB', hlTime: 100, amountWei: 500n });
    const b = pending({ hlTxHash: '0xhlA', hlTime: 100, amountWei: 500n });
    const tx0 = nativeTx('0xaaa', 500n, { txIndex: 0, nanorethHash: '0xtx0' });
    const tx1 = nativeTx('0xaaa', 500n, { txIndex: 1, nanorethHash: '0xtx1' });
    const out = matchPendingToSystemTxs([a, b], [tx1, tx0]);
    // pending sorted (hlTime, hlTxHash): 0xhlA then 0xhlB; txs by txIndex: tx0 then tx1.
    expect(out).toEqual([
      { hlTxHash: '0xhlA', systemTx: tx0, ambiguousMatch: true },
      { hlTxHash: '0xhlB', systemTx: tx1, ambiguousMatch: true },
    ]);
  });

  it('never reuses an EVM tx across assignments', () => {
    const a = pending({ hlTxHash: '0xa', amountWei: 1n });
    const b = pending({ hlTxHash: '0xb', amountWei: 1n });
    const tx0 = nativeTx('0xaaa', 1n, { txIndex: 0, nanorethHash: '0xt0' });
    const tx1 = nativeTx('0xaaa', 1n, { txIndex: 1, nanorethHash: '0xt1' });
    const hashes = matchPendingToSystemTxs([a, b], [tx0, tx1]).map((m) => m.systemTx.nanorethHash);
    expect(new Set(hashes).size).toBe(2);
  });

  it('ignores non-ERC20-transfer system txs (e.g. coreReceiveWithData) without throwing', () => {
    const p = pending({ recipient: '0xaaa', assetKey: 'native', amountWei: 500n });
    const nonTransfer = baseTx({
      from: '0x2000000000000000000000000000000000000abc',
      to: '0xsomecontract',
      value: 0n,
      input: '0x6ddde35e0000000000000000000000000000000000000000000000000000000000000001',
      nanorethHash: '0xnoise',
    });
    const real = nativeTx('0xaaa', 500n, { nanorethHash: '0xreal' });
    expect(matchPendingToSystemTxs([p], [nonTransfer, real])).toEqual([
      { hlTxHash: '0xhl1', systemTx: real, ambiguousMatch: false },
    ]);
  });

  it('surplus pending (2 pending, 1 tx in window): one matches, the other stays unmatched', () => {
    const a = pending({ hlTxHash: '0xa', hlTime: 100, amountWei: 9n });
    const b = pending({ hlTxHash: '0xb', hlTime: 200, amountWei: 9n });
    const out = matchPendingToSystemTxs([a, b], [nativeTx('0xaaa', 9n)]);
    expect(out).toHaveLength(1);
    expect(out[0]!.hlTxHash).toBe('0xa'); // earlier hlTime wins
    // Only one in-window candidate for the matched record → not ambiguous (per-record rule).
    expect(out[0]!.ambiguousMatch).toBe(false);
  });

  it('rejects a candidate outside the record window even if key matches', () => {
    const p = pending({ amountWei: 7n, fromBlock: 10, toBlock: 20 });
    const tx = nativeTx('0xaaa', 7n, { blockNumber: 99 });
    expect(matchPendingToSystemTxs([p], [tx])).toEqual([]);
  });
});
