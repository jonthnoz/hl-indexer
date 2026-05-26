import { Router } from 'express';
import { findByAnyHash, findByWallet } from '../persistence/transferRepository.js';
import { getCursorMeta } from '../persistence/cursorRepository.js';
import { asyncHandler, HttpError } from './errors.js';

export interface RouteOptions {
  /** Wallets reported by /health. */
  wallets: string[];
}

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Coerce a query param to a non-negative integer, falling back to `def` on NaN/missing. */
function nonNegInt(raw: unknown, def: number): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : def;
}

export function createRouter(opts: RouteOptions): Router {
  const router = Router();

  // Liveness + per-wallet cursor lag.
  router.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const now = Date.now();
      const wallets = await Promise.all(
        opts.wallets.map(async (wallet) => {
          const meta = await getCursorMeta(wallet);
          return {
            wallet,
            // Event-lag: how old the last ledger event is (grows on a quiet wallet — not a health signal).
            lastTime: meta?.lastTime ?? null,
            lagMs: meta ? now - meta.lastTime : null,
            // Poll-health: when the indexer last polled this wallet (stuck ⇒ high pollLagMs).
            lastPolledAt: meta?.updatedAt ?? null,
            pollLagMs: meta ? now - meta.updatedAt.getTime() : null,
          };
        }),
      );
      res.json({ status: 'ok', wallets });
    }),
  );

  // All transfers for a wallet (newest first, paginated).
  router.get(
    '/transfers',
    asyncHandler(async (req, res) => {
      const wallet = req.query.wallet;
      if (typeof wallet !== 'string' || wallet.length === 0) {
        throw new HttpError(400, 'query param "wallet" is required');
      }
      if (!ADDRESS_RE.test(wallet)) {
        throw new HttpError(400, 'query param "wallet" must be a 0x-prefixed 20-byte address');
      }
      // Floor at 1 (outermost) so it wins over the cap: limit=0 must never reach
      // Mongoose's `.limit(0)`, which means "no limit" and would dump the collection.
      const limit = Math.max(Math.min(nonNegInt(req.query.limit, DEFAULT_LIMIT), MAX_LIMIT), 1);
      const skip = nonNegInt(req.query.skip, 0);
      const transfers = await findByWallet(wallet, { limit, skip });
      res.json({ count: transfers.length, transfers });
    }),
  );

  // A single transfer by either its HL or EVM hash.
  router.get(
    '/transfers/:hash',
    asyncHandler(async (req, res) => {
      const doc = await findByAnyHash(String(req.params.hash));
      if (!doc) throw new HttpError(404, 'transfer not found');
      res.json(doc);
    }),
  );

  return router;
}
