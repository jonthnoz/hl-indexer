# hl-indexer

A chain-wide indexer for **HyperCore → HyperEVM** token bridges. It detects every bridge on HyperEVM (across all wallets), enriches each one with its originating HyperCore ledger record, and serves the result over a small REST API with Prometheus metrics and health probes.

## What it indexes

When a HyperCore account bridges a token to HyperEVM, the protocol emits a **system transaction** on HyperEVM (chain id `999`) that credits the recipient:

- `type = 0x0`, `gasPrice = 0`, and `from` is a **system address** — `0x20…` followed by the big-endian token index, or `0x2222…2222` for native HYPE.
- The payload is either an ERC-20 `transfer()` (`0xa9059cbb`) for spot tokens or a native value transfer for HYPE.

The indexer tails HyperEVM, recognizes these system txs structurally (so it catches all wallets, not a fixed list), records each as a transfer, then matches it back to the HyperCore side via the `userNonFundingLedgerUpdates` info endpoint to attach the Core transaction hash, sender, and timestamp.

## How it works

Two processes share one image and one MongoDB:

- **worker** (`src/bin/worker.ts`) — the indexing pipeline:
  1. **Primary loop** tails the archive RPC (`eth_getBlockByNumber`, system txs inline), classifies system txs, and persists them. Far from head it batches; near head it processes block-by-block.
  2. **Enrichment loop** matches each persisted bridge against the HyperCore ledger window for the recipient and finalizes it with the Core hash.
  3. **Hash-verification spot-check** periodically re-fetches a recent detected block from the official RPC and confirms the system-tx set + the recomputed transaction hash agree (observability only — never gates ingestion).
- **api** (`src/bin/api.ts`) — read-only REST over the indexed data.

**Design notes**

- **Archive-primary, official-as-verifier.** The archive RPC is the bulk scan source (inline system txs, generous limits); the official RPC is the canonical oracle used only to spot-check detected blocks (it is rate-limited, so it is unsuitable for bulk scanning, not as a data source).
- **Detect-first + idempotent replay.** Rows are keyed on `(evmBlockNumber, evmTransactionIndex)` with insert-only upserts, so a crash between persist and cursor-advance replays safely with no duplicates and never clobbers an already-enriched row.
- **Position-aware enrichment.** When several bridges share `(recipient, token, amount)` in a short window, EVM detections (ordered by `block, txIndex`) are paired with HyperCore records (ordered by `time`). The lookup window is `[evmTimestamp − 120s, evmTimestamp + 5s]`; the small forward buffer absorbs the fact that EVM block timestamps are whole seconds while the Core ledger time is millisecond-precise.
- **Health probe triad** — `/livez` (process alive), `/readyz` (Mongo reachable; the container healthcheck target), `/healthz` (indexing freshness).

## Quick start

```sh
cp .env.example .env
docker compose up --build
```

- REST API on `http://localhost:3000`.
- MongoDB and the worker run on the Compose network; the worker's metrics port is internal-only (Prometheus scrapes it from inside the network).

> The Compose MongoDB runs without authentication for a one-command demo. In production, set `MONGO_INITDB_ROOT_USERNAME` / `MONGO_INITDB_ROOT_PASSWORD` and a credentialed `MONGO_URI`, and point the worker/API at a **dedicated, low-latency HyperEVM RPC** (see Operational notes).

## Local development

Requires Node 22. The checks need no services — `npm test` spins its own in-memory Mongo (downloading a `mongod` binary on first run):

```sh
npm ci
npm run typecheck      # tsc --noEmit
npm test               # vitest
npm run lint           # oxlint
```

To run the worker/api directly (outside Docker) you need a `.env` and a reachable Mongo:

```sh
cp .env.example .env                            # MONGO_URI defaults to localhost:27017
docker run --rm -d -p 27017:27017 mongo:7.0.15  # or point MONGO_URI at your own Mongo
npm run worker   # one terminal
npm run api      # another terminal
```

## Configuration

All configuration is via environment variables (validated at startup; an invalid value aborts the process with a readable error). See `.env.example`.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `MONGO_URI` | yes | — | MongoDB connection string |
| `ARCHIVE_RPC_URL` | no | HyperLend public archive | Primary block-scan RPC |
| `OFFICIAL_RPC_URL` | no | `rpc.hyperliquid.xyz/evm` | Canonical RPC for hash verification |
| `HL_INFO_URL` | no | `api.hyperliquid.xyz/info` | HyperCore info endpoint (enrichment) |
| `START_BLOCK` | no | head − 50000 | Backfill anchor when no cursor exists |
| `WATCHLIST_ADDRESSES` | no | demo set | Addresses surfaced by `/watchlist` (demo aid only — see below) |
| `API_PORT` | no | `3000` | REST API port (host-published) |
| `WORKER_METRICS_PORT` | no | `3001` | Worker metrics port (internal) |
| `LOG_LEVEL` | no | `info` | winston level |

## API

| Method | Path | Description |
|---|---|---|
| `GET` | `/transfers?address=<0x…>&limit=<1-200>&before=<block>:<txIndex>` | Transfers where the wallet is sender or receiver, newest first. Keyset pagination via `before`; the response includes `nextBefore`. |
| `GET` | `/transfer/:hash` | One transfer by EVM hash, recomputed official hash, or HyperCore hash (0x + 32-byte hex). `400` if malformed, `404` if absent. |
| `GET` | `/watchlist` | The configured demo addresses with their transfer counts. |
| `GET` | `/healthz` | Indexing status; `503` only on heartbeat staleness. Stays `200` when alive-but-RPC-degraded. |
| `GET` | `/readyz` | `200` when Mongo is reachable, else `503` (container healthcheck). |
| `GET` | `/livez` | Shallow process-alive. |
| `GET` | `/metrics` | Prometheus metrics for the API process. |


**`/watchlist` is a convenience aid, not a filter.** Detection is chain-wide — the indexer records every bridge regardless of `WATCHLIST_ADDRESSES`. The endpoint and env var simply give a starting set of wallets (with counts) to plug into `/transfers?address=`.

## Observability

- **Worker metrics** (`WORKER_METRICS_PORT`, internal): RPC / HyperCore-lookup / hash-verify outcome counters, enrichment queue gauges, cursor / head-lag / last-success gauges, and `transfers_matched` / `transfers_enrich_failed` counters.
- **API metrics** (`/metrics`): log-event counter, build info, and default process metrics. The API never queries Mongo on a scrape; exact DB counts are in `/healthz`.
- The worker logs an indexing-phase line on each backfill↔live transition (with hysteresis to avoid flapping), so its position is visible without a metrics scrape.

## Operational notes

- **Use a dedicated, low-latency HyperEVM RPC in production.** The worker processes whatever blocks accumulated since the last tick (1–25), so near the tip it tracks head within a couple of blocks; a dedicated endpoint sustains that block rate and avoids the public archive pool's request caps during deep backfills.
- **Outbound rate limiting.** Each upstream is paced by a token bucket: the archive RPC (shared across the block scan + the decimals fan-out), the official RPC, and the HyperCore `/info` endpoint. The HL bucket matters most during a deep/genesis backfill, where the enrichment loop runs near HL's `/info` weight budget and concurrent `spotMeta` refreshes would otherwise push it over; the reactive 429 pause (Retry-After-aware) remains the backstop.

## Project layout

- `src/bin/` — process entrypoints (worker, api)
- `src/config/` — env validation + tuning constants
- `src/domain/` — pure logic, no I/O (classifier, system addresses, hashing, matching)
- `src/clients/` — archive / official RPC + HyperCore info wrappers, rate limiter
- `src/repositories/` — MongoDB access via Typegoose
- `src/services/` — orchestration loops (primary, enrichment, verifier, token refresh, recovery)
- `src/api/` — Express routes + zod validators
- `src/lifecycle/` — startup, graceful shutdown, signal handling
- `src/metrics/` — shared registry factory + log-events transport
- `src/worker/` — worker-side /metrics server + registry
- `test/` — vitest specs, mirroring `src/`
