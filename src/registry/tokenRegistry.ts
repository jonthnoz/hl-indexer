import { isBridgeable } from '../domain/bridge.js';
import { toEvmWei } from '../domain/decimals.js';
import { systemAddressOf } from '../domain/systemAddress.js';
import type { SpotToken } from '../domain/types.js';

/** Minimal slice of the Hyperliquid client the registry needs. */
export interface SpotMetaSource {
  spotMeta(): Promise<{ tokens: SpotToken[] }>;
}

export interface TokenRegistry {
  /**
   * Resolve the token for an in-scope `send` delta by its name AND its system
   * address (`delta.destination`). HIP-1 names aren't guaranteed unique, but
   * `systemAddressOf` is unique per token, so the address disambiguates dupes.
   * Reconciles a stale snapshot on demand — see `createTokenRegistry`.
   */
  resolve(name: string, systemAddress: string): Promise<SpotToken | undefined>;
  isBridgeable(token: SpotToken): boolean;
  systemAddressOf(token: SpotToken): string;
  toEvmWei(token: SpotToken, amount: string): bigint;
}

/** Min interval between on-demand refreshes for the same name (storm guard). */
const STALE_REFRESH_COOLDOWN_MS = 60_000;

/**
 * In-memory token registry backed by `spotMeta`, with cooldown-gated refresh-on-stale.
 *
 * A snapshot looks stale for a name when the name is **absent** (newly-deployed token)
 * or a candidate **matched by its system address is cached as `!isBridgeable`** — what
 * an EVM link that landed *after* our snapshot looks like (`evmContract` was `null` when
 * we loaded). Either would otherwise make ingestion silently skip a real bridge and
 * advance the cursor past it. An *address* non-match (`pick` → `undefined`) is NOT a
 * staleness signal: ordinary sends to user wallets legitimately match no candidate, and
 * refreshing on those would storm `spotMeta` during a backfill.
 *
 * The first stale encounter of a name refreshes immediately (no loss); repeats are
 * throttled by `STALE_REFRESH_COOLDOWN_MS`, so a genuinely unlinkable token can't trigger
 * a refresh per row while a real late link still reconciles on the next interval. `now`
 * is injectable so tests can drive the cooldown deterministically.
 */
export function createTokenRegistry(
  client: SpotMetaSource,
  now: () => number = Date.now,
): TokenRegistry {
  const byName = new Map<string, SpotToken[]>();
  const refreshedAt = new Map<string, number>(); // name → last on-demand refresh (ms)
  let loaded = false;

  async function refresh(): Promise<void> {
    const { tokens } = await client.spotMeta();
    byName.clear();
    for (const t of tokens) (byName.get(t.name) ?? byName.set(t.name, []).get(t.name)!).push(t);
    loaded = true;
  }

  /** Among same-name candidates, the one whose system address matches. */
  function pick(name: string, systemAddress: string): SpotToken | undefined {
    const sys = systemAddress.toLowerCase();
    return byName.get(name)?.find((t) => systemAddressOf(t).toLowerCase() === sys);
  }

  /** Absent name, or a system-address match cached as unbridgeable (a stale EVM link). */
  function looksStale(name: string, token: SpotToken | undefined): boolean {
    return !byName.has(name) || (token !== undefined && !isBridgeable(token));
  }

  return {
    async resolve(name, systemAddress) {
      if (!loaded) await refresh();
      let token = pick(name, systemAddress);
      if (looksStale(name, token)) {
        const t = now();
        if (t - (refreshedAt.get(name) ?? -Infinity) >= STALE_REFRESH_COOLDOWN_MS) {
          refreshedAt.set(name, t);
          await refresh();
          token = pick(name, systemAddress);
        }
      }
      return token;
    },
    isBridgeable,
    systemAddressOf,
    toEvmWei,
  };
}
