// Runtime configuration from the environment, validated with zod. These are
// the nine vars mirrored in .env.example; internal tuning lives in constants.ts.
// loadEnv() is called once at startup by the worker/api entrypoints and throws
// a readable error on a missing/invalid var.

import { z } from "zod";

const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;

// Default demo watchlist (mirrors .env.example); the chain-wide indexer detects
// every wallet — this only scopes the API's /watchlist demo aid.
const DEFAULT_WATCHLIST = [
  "0x30d83d444e230f652e2c62cb5697c8dad503987b",
  "0x4f0a01badaa24f762cee620883f16c4460c06be0",
  "0xfacc5b022641e9905ba3bac29b26e6d6191f2b8b",
  "0x97e7d0c24d485aa07e8218528f8dfcd00ac63f75",
].join(",");

const emptyToUndefined = (v: unknown): unknown => (v === "" ? undefined : v);

const EnvSchema = z.object({
  // mongodb:// or mongodb+srv:// followed by a non-empty authority (host).
  MONGO_URI: z.string().regex(/^mongodb(\+srv)?:\/\/[^/]/, "MONGO_URI must be a mongodb:// or mongodb+srv:// URI with a host"),
  ARCHIVE_RPC_URL: z.string().url().default("https://rpc.hyperlend.finance/archive"),
  OFFICIAL_RPC_URL: z.string().url().default("https://rpc.hyperliquid.xyz/evm"),
  HL_INFO_URL: z.string().url().default("https://api.hyperliquid.xyz/info"),
  START_BLOCK: z.preprocess(emptyToUndefined, z.coerce.number().int().nonnegative().optional()),
  WATCHLIST_ADDRESSES: z
    .string()
    .default(DEFAULT_WATCHLIST)
    .transform((s) => s.split(",").map((a) => a.trim().toLowerCase()).filter((a) => a.length > 0))
    .pipe(z.array(z.string().regex(EVM_ADDRESS, "WATCHLIST_ADDRESSES must be 0x-prefixed 40-hex EVM addresses"))),
  API_PORT: z.coerce.number().int().positive().max(65535).default(3000),
  WORKER_METRICS_PORT: z.coerce.number().int().positive().max(65535).default(3001),
  LOG_LEVEL: z.enum(["error", "warn", "info", "http", "verbose", "debug", "silly"]).default("info"),
});

export type Env = z.infer<typeof EnvSchema>;

/**
 * Load a local `.env` into process.env for non-Docker runs (`npm run worker/api`).
 * Best-effort: Compose/CI inject env directly and have no `.env`, and Node's
 * loadEnvFile doesn't overwrite vars already set (so injected config wins).
 * Call once at startup, before loadEnv().
 */
export function loadDotEnvFile(): void {
  try {
    process.loadEnvFile();
  } catch {
    /* no .env — rely on the real environment */
  }
}

/**
 * Parse + validate the environment. Throws a `ZodError` listing every offending
 * var (each bin's `loadEnvOrExit` catches it and calls `fatal`). `source` is
 * injectable for tests.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return EnvSchema.parse(source);
}
