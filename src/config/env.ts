import { z } from 'zod';

/** The four wallets used as the default `WALLETS` set. */
export const SEED_WALLETS = [
  '0x30d83d444e230f652e2c62cb5697c8dad503987b',
  '0x4f0a01badaa24f762cee620883f16c4460c06be0',
  '0xfacc5b022641e9905ba3bac29b26e6d6191f2b8b',
  '0x97e7d0c24d485aa07e8218528f8dfcd00ac63f75',
];

/** Coerce an int env var (falling back to `def` when unset/empty) validated by `schema`. */
const boundedInt = <T extends z.ZodTypeAny>(def: number, schema: T) =>
  z.preprocess((v) => (v === undefined || v === '' ? def : v), schema);

/** Must be ≥ 1 (e.g. poll intervals/timeouts — 0 would hot-loop / time out instantly). */
const positiveInt = (def: number) => boundedInt(def, z.coerce.number().int().positive());
/** May be 0 (e.g. retry count, backoff, full-history start time). */
const nonNegInt = (def: number) => boundedInt(def, z.coerce.number().int().nonnegative());

/** A 0x-prefixed 20-byte (40 hex) address. */
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Default backfill start when `FROM_TIME_DEFAULT` is unset: a fixed recent epoch (2026-05-19).
 * Keeps the out-of-the-box backfill small (fast first run) and tests deterministic — no `now()`
 * math. Set `FROM_TIME_DEFAULT=0` for full history from genesis, or any ms epoch for a window. */
export const DEFAULT_FROM_TIME_MS = 1_779_148_800_000;

/** Resolve the backfill start (ms): unset → {@link DEFAULT_FROM_TIME_MS}; `0` → genesis; any
 * other value verbatim. Rejects non-integer / negative input. */
function parseFromTimeDefault(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_FROM_TIME_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid FROM_TIME_DEFAULT: "${raw}"`);
  return n;
}

const csvWallets = z
  .string()
  .optional()
  .transform((v) =>
    v === undefined || v.trim() === ''
      ? SEED_WALLETS
      : v
          .split(',')
          .map((w) => w.trim().toLowerCase())
          .filter((w) => w.length > 0),
  )
  .refine((ws) => ws.length > 0, 'WALLETS must be a non-empty list')
  .refine((ws) => ws.every((w) => ADDRESS_RE.test(w)), 'WALLETS must all be 0x 20-byte addresses')
  .refine((ws) => new Set(ws).size === ws.length, 'WALLETS must not contain duplicates');

/** Parse "0xaddr=ms;0xaddr=ms" into a lowercased map; rejects malformed/invalid entries. */
function parseOverrides(raw: string | undefined): Record<string, number> {
  if (!raw || raw.trim() === '') return {};
  const out: Record<string, number> = {};
  for (const pair of raw.split(';')) {
    if (pair.trim() === '') continue; // tolerate a trailing ';'
    const [addr, ms] = pair.split('=');
    if (!addr || ms === undefined) throw new Error(`Invalid FROM_TIME_OVERRIDES entry: "${pair}"`);
    const key = addr.trim().toLowerCase();
    if (!ADDRESS_RE.test(key)) throw new Error(`Invalid FROM_TIME_OVERRIDES address: "${addr}"`);
    const n = Number(ms);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`Invalid FROM_TIME_OVERRIDES entry: "${pair}"`);
    }
    out[key] = n;
  }
  return out;
}

const Schema = z.object({
  MONGODB_URI: z.string().min(1),
  HL_INFO_URL: z.string().optional().default('https://api.hyperliquid.xyz/info'),
  HYPEREVM_RPC_URL: z.string().optional().default('https://rpc.hyperliquid.xyz/evm'),
  HYPEREVM_FALLBACK_RPC_URL: z.string().optional(),
  HYPEREVM_CHAIN_ID: positiveInt(999),
  WALLETS: csvWallets,
  FROM_TIME_DEFAULT: z.string().optional(),
  FROM_TIME_OVERRIDES: z.string().optional(),
  INGEST_POLL_MS: positiveInt(15_000),
  RESOLVE_POLL_MS: positiveInt(10_000),
  RESOLVE_MAX_ATTEMPTS: positiveInt(10),
  RESOLVE_BATCH_SIZE: positiveInt(25),
  HTTP_TIMEOUT_MS: positiveInt(15_000),
  HTTP_MAX_RETRIES: nonNegInt(5),
  HTTP_BACKOFF_BASE_MS: nonNegInt(250),
  // Request pacing (0 disables). Primary EVM RPC is count-limited (100 req/min); the HL
  // info API is weight-limited (1200 weight/min, our calls are weight 20). Defaults sit
  // under each real cap for headroom; the fallback RPC is unthrottled by default.
  HYPEREVM_RPC_MAX_RPM: nonNegInt(90),
  HYPEREVM_FALLBACK_RPC_MAX_RPM: nonNegInt(0),
  HL_INFO_MAX_WEIGHT_PER_MIN: nonNegInt(1000),
  PORT: boundedInt(3000, z.coerce.number().int().positive().max(65535)),
  LOG_LEVEL: z.string().optional().default('info'),
});

export interface Config {
  mongodbUri: string;
  hlInfoUrl: string;
  hyperevmRpcUrl: string;
  hyperevmFallbackRpcUrl: string | undefined;
  hyperevmChainId: number;
  wallets: string[];
  fromTimeDefault: number;
  fromTimeOverrides: Record<string, number>;
  ingestPollMs: number;
  resolvePollMs: number;
  resolveMaxAttempts: number;
  resolveBatchSize: number;
  httpTimeoutMs: number;
  httpMaxRetries: number;
  httpBackoffBaseMs: number;
  hyperevmRpcMaxRpm: number;
  hyperevmFallbackRpcMaxRpm: number;
  hlInfoMaxWeightPerMin: number;
  port: number;
  logLevel: string;
}

/**
 * Load a local `.env` into `process.env` for non-Docker runs (`npm run dev:*` /
 * `npm run start:*`). Docker injects env via compose, so there is no `.env` in the
 * container — a missing file is a deliberate no-op. Call once at process startup
 * before {@link loadConfig}. Uses Node's built-in env-file loader (no dependency).
 */
export function loadDotEnv(): void {
  try {
    process.loadEnvFile();
  } catch {
    /* no .env present — rely on the real environment (Docker, CI, exported vars) */
  }
}

/**
 * Validate and normalize configuration from an env-like object (defaults to
 * `process.env`). Throws a descriptive error on invalid input.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const p = Schema.parse(env);
  const fallback = p.HYPEREVM_FALLBACK_RPC_URL?.trim();
  return {
    mongodbUri: p.MONGODB_URI,
    hlInfoUrl: p.HL_INFO_URL,
    hyperevmRpcUrl: p.HYPEREVM_RPC_URL,
    hyperevmFallbackRpcUrl: fallback ? fallback : undefined,
    hyperevmChainId: p.HYPEREVM_CHAIN_ID,
    wallets: p.WALLETS,
    fromTimeDefault: parseFromTimeDefault(p.FROM_TIME_DEFAULT),
    fromTimeOverrides: parseOverrides(p.FROM_TIME_OVERRIDES),
    ingestPollMs: p.INGEST_POLL_MS,
    resolvePollMs: p.RESOLVE_POLL_MS,
    resolveMaxAttempts: p.RESOLVE_MAX_ATTEMPTS,
    resolveBatchSize: p.RESOLVE_BATCH_SIZE,
    httpTimeoutMs: p.HTTP_TIMEOUT_MS,
    httpMaxRetries: p.HTTP_MAX_RETRIES,
    httpBackoffBaseMs: p.HTTP_BACKOFF_BASE_MS,
    hyperevmRpcMaxRpm: p.HYPEREVM_RPC_MAX_RPM,
    hyperevmFallbackRpcMaxRpm: p.HYPEREVM_FALLBACK_RPC_MAX_RPM,
    hlInfoMaxWeightPerMin: p.HL_INFO_MAX_WEIGHT_PER_MIN,
    port: p.PORT,
    logLevel: p.LOG_LEVEL,
  };
}
