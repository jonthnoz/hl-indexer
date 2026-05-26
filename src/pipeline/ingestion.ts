import { isInScopeBridge } from '../domain/bridge.js';
import { HYPE_NAME } from '../domain/constants.js';
import { advanceCursor, filterUnseen, initialCursor } from '../domain/cursor.js';
import type { LedgerRow } from '../domain/types.js';
import type { TokenRegistry } from '../registry/tokenRegistry.js';
import { getCursor, saveCursor } from '../persistence/cursorRepository.js';
import { upsertPending, type NewTransferInput } from '../persistence/transferRepository.js';

/** Hyperliquid ledger page size cap; a full page implies more history to fetch. */
export const HL_PAGE_CAP = 2000;

export interface IngestionDeps {
  hlClient: {
    userNonFundingLedgerUpdates(
      user: string,
      startTime: number,
      endTime?: number,
    ): Promise<LedgerRow[]>;
  };
  registry: TokenRegistry;
  /** Backfill start time (ms) for a wallet with no cursor yet. */
  fromTimeFor: (wallet: string) => number;
}

export interface IngestionResult {
  rowCount: number;
  bridgeCount: number;
  /** True when a full page was returned (caller should fetch again immediately). */
  fullPage: boolean;
}

/**
 * Run one ingestion cycle for a wallet: fetch the next ledger page from the
 * cursor, persist in-scope `sendAsset` (spot→spot) bridges as `pending`, and
 * advance the cursor. Idempotent and restart-safe (cursor + unique hlTxHash).
 */
export async function runIngestionCycle(
  wallet: string,
  deps: IngestionDeps,
): Promise<IngestionResult> {
  const w = wallet.toLowerCase();
  const cursor = (await getCursor(w)) ?? initialCursor(deps.fromTimeFor(w));

  const rows = await deps.hlClient.userNonFundingLedgerUpdates(w, cursor.lastTime);
  const fresh = filterUnseen(rows, cursor);

  let bridgeCount = 0;
  for (const row of fresh) {
    const input = await toBridgeInput(row, w, deps.registry);
    if (input) {
      await upsertPending(input);
      bridgeCount++;
    }
  }

  // Advance from the full page (includes boundary rows) so dedupe stays correct.
  await saveCursor(w, advanceCursor(cursor, rows));

  // A full page with no fresh rows is the same-ms residual (≥2000 rows pinned at
  // `lastTime`): re-fetching can't advance past it, so don't signal a drain.
  return {
    rowCount: rows.length,
    bridgeCount,
    fullPage: rows.length >= HL_PAGE_CAP && fresh.length > 0,
  };
}

/** Map an in-scope bridge row to a persistable record, or null if not in scope. */
async function toBridgeInput(
  row: LedgerRow,
  wallet: string,
  registry: TokenRegistry,
): Promise<NewTransferInput | null> {
  const { delta } = row;
  // Cheap pre-checks before touching the registry (avoids needless lookups).
  if (delta.type !== 'send' || delta.sourceDex !== 'spot' || delta.destinationDex !== 'spot') {
    return null;
  }
  if (!delta.token || !delta.amount || !delta.user || !delta.destination) return null;

  // Resolve by name AND destination (the system address) so duplicate names
  // can't mis-resolve; `delta.destination` is guaranteed present by the guard above.
  const token = await registry.resolve(delta.token, delta.destination);
  if (!token || !isInScopeBridge(delta, token)) return null;

  return {
    hlTxHash: row.hash,
    wallet,
    sender: delta.user.toLowerCase(),
    // Core→EVM credits the sender's own address (self-bridge).
    receiver: delta.user.toLowerCase(),
    hlDestination: delta.destination.toLowerCase(),
    hlToken: token.name,
    hlTokenIndex: token.index,
    evmContract: token.evmContract?.address.toLowerCase() ?? null,
    isNative: token.name === HYPE_NAME,
    amount: delta.amount,
    amountWei: registry.toEvmWei(token, delta.amount).toString(),
    usdcValue: delta.usdcValue ?? null,
    fee: delta.fee ?? '0',
    nativeTokenFee: delta.nativeTokenFee ?? '0',
    hlTime: new Date(row.time),
  };
}
