// One token-refresh iteration: refresh the map, bump the heartbeat (always,
// success or failure), then — only on a successful refresh — run the recovery
// sweep. Heartbeat is bumped before the sweep so a slow sweep can't stall
// liveness. The interval runner lives in the worker entrypoint.

import type { TokenLookup } from "../domain/classifier.js";
import { logger, type Logger } from "../logger.js";
import { bumpTokenRefresh } from "../repositories/workerHealth.js";
import { recoverUnknownSystemAddresses } from "./recovery.js";

export interface RefreshableTokenMap extends TokenLookup {
  refresh(): Promise<boolean>;
}

export async function tokenRefreshTick(tokenMap: RefreshableTokenMap, log: Logger = logger): Promise<void> {
  const ok = await tokenMap.refresh();
  const now = new Date();
  await bumpTokenRefresh(ok ? { heartbeatAt: now, tokenMapRefreshedAt: now } : { heartbeatAt: now });
  if (ok) {
    await recoverUnknownSystemAddresses(tokenMap, log);
  }
}
