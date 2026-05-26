// In-memory token map: HYPE + ERC20-linked spot tokens, keyed by lowercased
// system address. Boot load is fatal on failure (an empty map would
// misclassify every bridge); later refreshes keep the previous snapshot on
// failure. The on-chain decimals() fan-out is diagnostic only.

import type { ArchiveClient } from "../clients/archiveClient.js";
import type { HlInfoClient } from "../clients/hlInfoClient.js";
import type { TokenLookup } from "../domain/classifier.js";
import type { TokenMeta } from "../domain/types.js";
import { logger, type Logger } from "../logger.js";

const DECIMALS_FANOUT_CONCURRENCY = 10;

function* chunks<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

export class TokenMap implements TokenLookup {
  private byAddr = new Map<string, TokenMeta>();
  private known: Set<string> = new Set();
  /** contract address → observed on-chain decimals(); cached across refreshes. */
  private readonly decimalsCache = new Map<string, number>();
  private refreshedAtValue: Date | null = null;

  constructor(
    private readonly hlInfo: HlInfoClient,
    private readonly archive: ArchiveClient,
    private readonly log: Logger = logger,
  ) {}

  /** Boot load. Throws on spotMeta failure → the worker's top-level catch exits. */
  async loadInitial(): Promise<void> {
    await this.populate(await this.hlInfo.spotMeta());
  }

  /** Periodic refresh. Returns false (keeping the previous snapshot) on failure. */
  async refresh(): Promise<boolean> {
    let tokens: TokenMeta[];
    try {
      tokens = await this.hlInfo.spotMeta();
    } catch (err) {
      this.log.warn("spotMeta refresh failed; keeping previous token map", {
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    await this.populate(tokens);
    return true;
  }

  private async populate(rawTokens: TokenMeta[]): Promise<void> {
    // Normalise addresses at the boundary so keys/lookups can't drift on
    // case regardless of what the producer emits.
    const tokens = rawTokens.map((t) => ({
      ...t,
      systemAddress: t.systemAddress.toLowerCase(),
      evmContract: t.evmContract === null ? null : t.evmContract.toLowerCase(),
    }));

    const needDecimals = tokens.filter(
      (t) => t.evmContract !== null && !this.decimalsCache.has(t.evmContract),
    );
    await this.fanOutDecimals(needDecimals);

    const byAddr = new Map<string, TokenMeta>();
    const known = new Set<string>();
    for (const t of tokens) {
      const onChain = t.evmContract === null ? undefined : this.decimalsCache.get(t.evmContract);
      byAddr.set(t.systemAddress, onChain === undefined ? t : { ...t, erc20Decimals: onChain });
      known.add(t.systemAddress);
      if (onChain !== undefined && onChain !== t.evmDecimals) {
        this.log.warn("erc20 decimals() diverges from protocol scale", {
          token: t.name,
          evmContract: t.evmContract,
          onChainDecimals: onChain,
          protocolDecimals: t.evmDecimals,
        });
      }
    }
    this.byAddr = byAddr;
    this.known = known;
    this.refreshedAtValue = new Date();
  }

  private async fanOutDecimals(tokens: TokenMeta[]): Promise<void> {
    for (const chunk of chunks(tokens, DECIMALS_FANOUT_CONCURRENCY)) {
      const settled = await Promise.allSettled(
        chunk.map(async (t) => ({
          contract: t.evmContract as string,
          decimals: await this.archive.getErc20Decimals(t.evmContract as string),
        })),
      );
      for (const result of settled) {
        if (result.status === "fulfilled") {
          this.decimalsCache.set(result.value.contract, result.value.decimals);
        } else {
          this.log.warn("decimals() fetch failed; treating as unknown (diagnostic only)", {
            err: result.reason instanceof Error ? result.reason.message : String(result.reason),
          });
        }
      }
    }
  }

  // TokenLookup
  get(systemAddress: string): TokenMeta | undefined {
    return this.byAddr.get(systemAddress.toLowerCase());
  }

  has(systemAddress: string): boolean {
    return this.known.has(systemAddress.toLowerCase());
  }

  knownSystemAddresses(): ReadonlySet<string> {
    return this.known;
  }

  get refreshedAt(): Date | null {
    return this.refreshedAtValue;
  }
}
