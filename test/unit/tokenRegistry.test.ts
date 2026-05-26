import { describe, expect, it, vi } from 'vitest';
import { createTokenRegistry } from '../../src/registry/tokenRegistry.js';
import { systemAddressOf } from '../../src/domain/systemAddress.js';
import type { SpotToken } from '../../src/domain/types.js';

const HYPE: SpotToken = { name: 'HYPE', index: 150, weiDecimals: 8, evmContract: null };
const UXPL: SpotToken = {
  name: 'UXPL',
  index: 343,
  weiDecimals: 6,
  evmContract: { address: '0x33af', evm_extra_wei_decimals: 12 },
};

const clientReturning = (...pages: SpotToken[][]) => {
  const spotMeta = vi.fn();
  pages.forEach((tokens) => spotMeta.mockResolvedValueOnce({ tokens }));
  // Repeat the last page for any further calls.
  spotMeta.mockResolvedValue({ tokens: pages[pages.length - 1] ?? [] });
  return { spotMeta };
};

describe('tokenRegistry', () => {
  it('loads once and resolves a cached token by name + system address', async () => {
    const client = clientReturning([HYPE, UXPL]);
    const reg = createTokenRegistry(client);
    expect(await reg.resolve('HYPE', systemAddressOf(HYPE))).toEqual(HYPE);
    expect(await reg.resolve('HYPE', systemAddressOf(HYPE))).toEqual(HYPE);
    expect(client.spotMeta).toHaveBeenCalledTimes(1); // cache hit, no refetch
  });

  it('refreshes on a name miss to pick up a newly-deployed token', async () => {
    const client = clientReturning([HYPE], [HYPE, UXPL]);
    const reg = createTokenRegistry(client);
    expect(await reg.resolve('UXPL', systemAddressOf(UXPL))).toEqual(UXPL);
    expect(client.spotMeta).toHaveBeenCalledTimes(2); // initial load + refresh-on-(name)-miss
  });

  it('returns undefined for a genuinely unknown name, after exactly one refresh', async () => {
    const client = clientReturning([HYPE]);
    const reg = createTokenRegistry(client);
    expect(await reg.resolve('ZZZ', '0x20'.padEnd(42, '0'))).toBeUndefined();
    expect(client.spotMeta).toHaveBeenCalledTimes(2); // initial load + one refresh-on-miss
  });

  it('disambiguates duplicate names by the system address', async () => {
    const dupA: SpotToken = { name: 'DUP', index: 100, weiDecimals: 6, evmContract: null };
    const dupB: SpotToken = {
      name: 'DUP',
      index: 200,
      weiDecimals: 8,
      evmContract: { address: '0xbbbb', evm_extra_wei_decimals: 0 },
    };
    const reg = createTokenRegistry(clientReturning([dupA, dupB]));
    expect(await reg.resolve('DUP', systemAddressOf(dupB))).toEqual(dupB);
    expect(await reg.resolve('DUP', systemAddressOf(dupA))).toEqual(dupA);
  });

  it('does NOT refresh when the name is known but no candidate matches the address', async () => {
    const client = clientReturning([HYPE, UXPL]);
    const reg = createTokenRegistry(client);
    // 'HYPE' exists, but the destination is some unrelated address (e.g. an ordinary
    // send to a user wallet) → undefined, and crucially no spotMeta refetch (no storm).
    expect(await reg.resolve('HYPE', '0x000000000000000000000000000000000000dead')).toBeUndefined();
    expect(client.spotMeta).toHaveBeenCalledTimes(1);
  });

  it('refreshes once when a present token is still unlinked, picking up a later EVM link', async () => {
    const UNLINKED: SpotToken = { name: 'LINK', index: 400, weiDecimals: 6, evmContract: null };
    const LINKED: SpotToken = {
      name: 'LINK',
      index: 400,
      weiDecimals: 6,
      evmContract: { address: '0xabcd', evm_extra_wei_decimals: 0 },
    };
    // Snapshot 1: token present but unlinked. Snapshot 2: same token, now linked.
    const client = clientReturning([HYPE, UNLINKED], [HYPE, LINKED]);
    const reg = createTokenRegistry(client);

    const resolved = await reg.resolve('LINK', systemAddressOf(UNLINKED));
    expect(resolved).toEqual(LINKED); // stale-linkage refresh returned the linked token
    expect(reg.isBridgeable(resolved!)).toBe(true);
    expect(client.spotMeta).toHaveBeenCalledTimes(2); // initial load + one staleness refresh
  });

  it('does not storm when a token stays genuinely unlinkable', async () => {
    const UNLINKED: SpotToken = { name: 'NOEVM', index: 401, weiDecimals: 6, evmContract: null };
    const client = clientReturning([HYPE, UNLINKED]); // every snapshot keeps it unlinked
    const reg = createTokenRegistry(client, () => 5_000_000); // fixed clock → all calls within cooldown

    await reg.resolve('NOEVM', systemAddressOf(UNLINKED)); // initial load + one refresh attempt
    await reg.resolve('NOEVM', systemAddressOf(UNLINKED)); // within cooldown: no further refresh
    await reg.resolve('NOEVM', systemAddressOf(UNLINKED));
    expect(client.spotMeta).toHaveBeenCalledTimes(2); // bounded, not once-per-call
  });

  it('reconciles a late EVM link once the cooldown elapses', async () => {
    const UNLINKED: SpotToken = { name: 'LATE', index: 402, weiDecimals: 6, evmContract: null };
    const LINKED: SpotToken = {
      name: 'LATE',
      index: 402,
      weiDecimals: 6,
      evmContract: { address: '0xfeed', evm_extra_wei_decimals: 0 },
    };
    // Snapshot stays unlinked across the first stale refresh, then the link lands.
    const client = clientReturning([HYPE, UNLINKED], [HYPE, UNLINKED], [HYPE, LINKED]);
    let nowMs = 1_000_000;
    const reg = createTokenRegistry(client, () => nowMs);

    expect(await reg.resolve('LATE', systemAddressOf(UNLINKED))).toEqual(UNLINKED);
    expect(client.spotMeta).toHaveBeenCalledTimes(2); // load + first stale refresh (still unlinked)

    await reg.resolve('LATE', systemAddressOf(UNLINKED)); // within cooldown → throttled
    expect(client.spotMeta).toHaveBeenCalledTimes(2);

    nowMs += 60_001; // past the 60s STALE_REFRESH_COOLDOWN_MS
    expect(await reg.resolve('LATE', systemAddressOf(UNLINKED))).toEqual(LINKED);
    expect(client.spotMeta).toHaveBeenCalledTimes(3); // re-refresh reconciles the link
  });

  it('delegates domain helpers', async () => {
    const reg = createTokenRegistry(clientReturning([HYPE, UXPL]));
    const uxpl = (await reg.resolve('UXPL', systemAddressOf(UXPL)))!;
    expect(reg.isBridgeable(uxpl)).toBe(true);
    expect(reg.systemAddressOf(uxpl)).toBe('0x2000000000000000000000000000000000000157');
    expect(reg.toEvmWei(uxpl, '1')).toBe(1_000_000_000_000_000_000n);
  });
});
