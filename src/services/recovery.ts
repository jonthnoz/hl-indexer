// Token cache-miss recovery sweep. Run after a successful token-map refresh:
// an unknown_system_address row whose address now resolves either advances to
// pending_hl (it carries a decoded transfer) or, if its input was never a
// transfer, becomes the terminal unknown_selector.

import { SWEEP_BATCH_SIZE } from "../config/constants.js";
import { formatWei } from "../domain/decimals.js";
import type { TokenLookup } from "../domain/classifier.js";
import { logger, type Logger } from "../logger.js";
import {
  findUnknownSystemAddressRows,
  promoteToPending,
  reclassifyToUnknownSelector,
} from "../repositories/transfers.js";

export interface RecoveryStats {
  promoted: number;
  reclassified: number;
}

export async function recoverUnknownSystemAddresses(
  tokens: TokenLookup,
  log: Logger = logger,
): Promise<RecoveryStats> {
  const rows = await findUnknownSystemAddressRows(SWEEP_BATCH_SIZE);
  const stats: RecoveryStats = { promoted: 0, reclassified: 0 };

  for (const row of rows) {
    try {
      const meta = tokens.get(row.tokenSystemAddress);
      if (meta === undefined) continue; // still unknown — leave for a later refresh

      const decoded = row.receiverWallet !== undefined && row.amountWei !== undefined;
      if (!decoded) {
        // Address resolved, but the input was never a transfer() — terminal.
        if (await reclassifyToUnknownSelector(row._id)) stats.reclassified += 1;
        continue;
      }

      const amountWei = BigInt(row.amountWei as string);
      const observed = row.tokenEvmContract ?? null;
      const promoted = await promoteToPending(row._id, {
        receiverWallet: row.receiverWallet as string,
        amountWei,
        amountFormatted: formatWei(amountWei, meta.evmDecimals),
        tokenName: meta.name,
        tokenEvmContract: observed,
        tokenContractMismatch: meta.evmContract !== null && observed !== meta.evmContract,
      });
      if (promoted) stats.promoted += 1;
    } catch (err) {
      log.warn("recovery sweep: row failed, leaving for next refresh", {
        id: String(row._id),
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (stats.promoted > 0 || stats.reclassified > 0) {
    log.info("token cache-miss recovery sweep", { ...stats });
  }
  return stats;
}
