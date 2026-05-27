# hl-indexer

Indexes **HyperCore → HyperEVM `sendAsset` (spot → spot) transfers** for a set of wallets: it scans each wallet's Hyperliquid ledger for spot-send-to-EVM actions, resolves the matching HyperEVM **system transaction**, and stores the combined record in MongoDB. A small REST API exposes the results.

> Scope is deliberately narrow — `sendAsset` actions where both `sourceDex` and `destinationDex` are `spot`. Legacy `spotTransfer` bridges and non-spot-sourced sends are out of scope (see [Scope & limitations](#scope--limitations)).

**This is the primary implementation.** It takes the requirement literally: Hyperliquid is the detection source, scoped to the configured wallets, with each `sendAsset` matched to its HyperEVM settlement.

I also built a **chain-wide variant** (`git checkout chain-wide`) that recognizes bridge system transactions *structurally* on HyperEVM, capturing every wallet on the chain rather than a fixed list. It covers more, but departs from the per-wallet Hyperliquid-sourced reading and carries more to operate. Its README covers the trade-off in full.

## How it works

A Core → EVM transfer is a Hyperliquid `sendAsset` whose `destination` is the token's **system address**. On HyperEVM the protocol then emits an out-of-band **system transaction**:

- **ERC20 token** → `transfer(recipient, amount)` on the linked ERC20 contract, from the token system address.
- **native HYPE** → a value transfer from `0x2222…2222` to the recipient.

The indexer reconstructs these and stores both sides. Three details drove the design:

1. **Read vs. write API.** `sendAsset` is a write-API name; the read API (`userNonFundingLedgerUpdates`) surfaces it as a `send` ledger delta. A bridge is a `send` with `sourceDex === destinationDex === "spot"` and `destination === systemAddressOf(token)`.
2. **The "phantom hash".** System txs are unsigned, so nodes synthesize a signature to derive a hash — and the official RPC and nanoreth (archive/explorers) use **different conventions**, producing two different hashes for the same tx. The **nanoreth-convention hash** is the addressable one **on nanoreth/archive nodes and explorers** (`eth_getTransactionByHash`); the **default official RPC returns `null`** for it (it only knows the official-convention hash, which is itself not retrievable via `getTransactionByHash`). So we store the nanoreth hash as the canonical `evmTxHash` (recomputing it from raw fields when resolving via the official `getSystemTxs` method) and keep the official hash as an audit field — official-side reconciliation is via `eth_getSystemTxsByBlockNumber(block)`, not `getTransactionByHash`. See `src/domain/canonicalHash.ts`.
3. **Decimals.** EVM decimals = `weiDecimals + evm_extra_wei_decimals` (HYPE is native 18). All amount math is BigInt.

One unsigned system tx yields two different hashes; only the nanoreth one resolves, so it's the canonical one we store:

```mermaid
flowchart TD
    S["HyperCore block data<br/>(raw fields, no tx hash)"] --> U["Unsigned system tx"]
    U --> O["Official RPC convention<br/>v = chainId·2 + 35, r = 0, s = 0"]
    U --> N["nanoreth / archive convention<br/>v = chainId·2 + 36, r = 1,<br/>s = 1 if HYPE, else fromAddress"]
    O --> OH["official hash —<br/>not resolvable via getTransactionByHash;<br/>kept as audit-only evmOfficialTxHash"]
    N --> NH["nanoreth hash —<br/>addressable on explorers / archive;<br/>stored as the canonical evmTxHash"]
```

EVM resolution uses `eth_getSystemTxsByBlockNumber` where available (it serves history), and falls back to scanning full blocks for `gasPrice == 0` txs on endpoints that lack the method (e.g. nanoreth archive). The method is chosen by a **capability probe**, not block age. Ingestion and resolution run as independent loops (`INGEST_POLL_MS` / `RESOLVE_POLL_MS`), so resolution proceeds concurrently with a long backfill; the two loops consume RPC quota independently and may trip provider rate limits during a large backfill — the retrying client (fail-fast on 4xx, backoff on 429/5xx) absorbs this, and `RESOLVE_POLL_MS` is tunable.

## Quick start (Docker)

```bash
cp .env.example .env        # optional; sensible public defaults are built in
docker compose up --build   # starts mongo + worker + api
```

The API is then on `http://localhost:3000`. The worker backfills each wallet from the configured start time (recent by default; set `FROM_TIME_DEFAULT=0` for full history) and tails forward.

```bash
curl -s localhost:3000/health | jq
curl -s "localhost:3000/transfers?wallet=0x30d83d444E230F652e2c62cb5697C8DaD503987b&limit=5" | jq
curl -s localhost:3000/transfers/<hlTxHash-or-evmTxHash> | jq
```

## Local development

Requires Node ≥ 22 and a MongoDB (e.g. `docker compose up -d mongo`).

```bash
npm ci
cp .env.example .env        # set MONGODB_URI (required)
npm run dev:worker          # ingest + resolve loop (tsx, watch)
npm run dev:api             # REST API (tsx, watch)
```

Build & run compiled:

```bash
npm run build
node dist/worker.js
node dist/api.js
```

## Configuration

All via env (see `.env.example`). Only `MONGODB_URI` is required; the rest default to public endpoints / the four default wallets. For local runs (`npm run dev:*` / `start:*`) a `.env` in the repo root is loaded automatically (Node's built-in env-file loader); under Docker, Compose injects the vars instead (and reads a host `.env` for `${VAR}` interpolation).

| Var                                                             | Default                            | Notes                                                                                                                      |
| --------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`                                                   | — (**required**)                   | Mongo connection string                                                                                                    |
| `HL_INFO_URL`                                                   | `https://api.hyperliquid.xyz/info` | Hyperliquid read API                                                                                                       |
| `HYPEREVM_RPC_URL`                                              | `https://rpc.hyperliquid.xyz/evm`  | Primary EVM RPC (ideally `getSystemTxs`-capable + historical)                                                              |
| `HYPEREVM_FALLBACK_RPC_URL`                                     | _(unset)_                          | Optional archive RPC (e.g. nanoreth); per-block fallback when the primary **errors** (never on an empty result)            |
| `HYPEREVM_CHAIN_ID`                                             | `999`                              | Used in the canonical-hash recompute                                                                                       |
| `WALLETS`                                                       | the 4 default wallets              | Comma-separated                                                                                                            |
| `FROM_TIME_DEFAULT` / `FROM_TIME_OVERRIDES`                     | recent / —                         | Backfill start (ms); unset = a recent fixed start (fast first run), `0` = full history; per-wallet `0xaddr=ms;…` overrides |
| `INGEST_POLL_MS` / `RESOLVE_POLL_MS`                            | `15000` / `10000`                  | Loop intervals                                                                                                             |
| `RESOLVE_MAX_ATTEMPTS`                                          | `10`                               | Retry budget before a record is marked `unresolved`                                                                        |
| `RESOLVE_BATCH_SIZE`                                            | `25`                               | Pending records resolved per cycle (smaller = steadier, more crash-resilient backfill progress)                            |
| `HTTP_TIMEOUT_MS` / `HTTP_MAX_RETRIES` / `HTTP_BACKOFF_BASE_MS` | `15000` / `5` / `250`              | RPC/HTTP resilience                                                                                                        |
| `HYPEREVM_RPC_MAX_RPM` / `HYPEREVM_FALLBACK_RPC_MAX_RPM`        | `90` / `0`                         | Primary EVM RPC request/min pacing (`0` disables); fallback unthrottled by default                                         |
| `HL_INFO_MAX_WEIGHT_PER_MIN`                                    | `1000`                             | HL info API weight/min pacing (`0` disables); each `/info` call is weight 20                                               |
| `PORT` / `LOG_LEVEL`                                            | `3000` / `info`                    |                                                                                                                            |

A client-side token bucket paces outbound requests _under_ each endpoint's published limit (EVM RPC is
count-limited, the HL info API is weight-limited), so backfill and bursts stay within budget instead of
relying on reactive 429 backoff. A `Retry-After` header is honored if a 429 carries one.

## REST API

- `GET /health` — liveness + per-wallet cursor lag.
- `GET /transfers?wallet=0x..&limit=&skip=` — a wallet's transfers, newest first. Pagination is offset-based (`skip`); since Mongo's `skip(n)` scans `n` rows server-side, very deep pages cost O(n) — fine at this traffic, but a cursor (`_id`-keyset) page would be the scale-up.
- `GET /transfers/:hash` — one transfer by **either** its Hyperliquid hash or its (canonical) EVM hash; `404` if unknown.

All responses are JSON — including a catch-all `404` for unmatched routes and a generic `500` that never leaks internals (full detail is logged server-side). Responses carry basic hardening headers (`nosniff`, `X-Frame-Options`, no `X-Powered-By`), each request emits a structured access log, async handler rejections are funnelled to one error middleware, and the server tunes keep-alive/headers timeouts and **shuts down gracefully** on `SIGTERM` (drains in-flight, 10s force-exit fallback).

Each stored transfer includes: `hlTxHash`, `evmTxHash` (+ `evmOfficialTxHash`, `evmHashSource`), `status`, `wallet`/`sender`/`receiver`, `hlToken`/`hlTokenIndex`/`evmContract`/`isNative`, `amount`/`amountWei`, block info, `ambiguousMatch`, and timestamps.

## Restartability

Per-wallet cursors (`{ lastTime, seenHashesAtLastTime }`) plus a unique index on `hlTxHash` make the worker **restartable with no reprocessing and no loss** — the inclusive page boundary is deduped by the seen-hash set. Ingestion (saw the HL event) and resolution (matched the EVM tx) advance independently, so a crash never strands a record.

A transfer's lifecycle — every transition is restart-safe, and nothing is silently dropped:

```mermaid
stateDiagram-v2
    [*] --> pending: ingestion upsert (unique hlTxHash)
    pending --> pending: window immature — budget untouched
    pending --> pending: searched, no match — attempts++
    pending --> matched: 4-tuple match within block window
    pending --> unresolved: attempts reach RESOLVE_MAX_ATTEMPTS, or amount unparseable
    matched --> [*]
    unresolved --> [*]: terminal — manual requeue
```

## Testing

```bash
npm test            # unit + integration (mongodb-memory-server), no live network
npm run test:coverage
npm run typecheck
npm run lint
```

Tests are TDD-first. Highlights: the canonical-hash recompute is checked against **both** real golden vectors (ERC20 `s = from`, HYPE `s = 1`); the cursor's same-millisecond page-boundary dedupe; collision handling; and full ingestion/resolution pipelines against an in-memory Mongo.

## Architecture

```
External sources                      Process (worker + api)                          Storage
----------------                      ----------------------                          -------

┌──────────────────────────┐
│  Hyperliquid /info API   │  send deltas
│  (HyperCore ledger)      │────────────┐
└──────────────────────────┘            │
                                        ▼
                          ┌────────────────────────────────────────────┐
                          │  WORKER  (two independent, cancellable     │
                          │          loops; one cycle never overlaps)  │
                          │                                            │
   userNonFundingLedger   │   ┌─────────────── INGESTION ───────────┐  │
   Updates(startTime) ───────▶│ HyperliquidClient → TokenRegistry   │  │        ┌───────────────────┐
                          │   │ (resolve token by name+sysAddr)     │  │        │  MongoDB          │
                          │   │ → isInScopeBridge? (send, spot→spot,│  │        │                   │
                          │   │   dest == systemAddressOf(token))   │  │ upsert │  transfers        │
                          │   │ → toEvmWei (decimals, BigInt)       │──┼───────▶│  (status: pending │
                          │   │ → upsert PENDING + advance cursor   │  │        │   /matched/       │
                          │   └─────────────────────────────────────┘  │ save   │   unresolved)     │
                          │                                            │ cursor │                   │
                          │   ┌─────────────── RESOLUTION ──────────┐  │◀───────│  cursors          │
                          │   │ findPending (oldest first)          │  │ read   │  {lastTime,       │
                          │   │ → EvmResolver.windowForTime         │  │ pending│  seenHashes,      │
                          │   │   (interpolation search on headers, │  │        │   updatedAt}      │
   eth_getSystemTxsBy ◀───────│    primary→fallback)                │  │        └───────────────────┘
   BlockNumber / block    │   │ → systemTxsInRange (probed method:  │  │              ▲
   scan (gasPrice==0)     │   │   system_txs | block_scan fallback) │  │ markMatched  │
                          │   │ → matcher: 4-tuple key              │──┼──────────────┘
   ┌───────────────────┐  │   │   (from, recipient, asset, amount)  │  │  / increment attempts
   │ HyperEVM JSON-RPC │◀─┼───│   within each record's block window │  │  / markUnresolved
   │ rpc.hyperliquid…  │  │   │ → recompute canonical (nanoreth)    │  │
   │  /evm (+fallback) │  │   │   evmTxHash; maturity-gate budget   │  │
   └───────────────────┘  │   └─────────────────────────────────────┘  │
                          └────────────────────────────────────────────┘
                                                                              (same MongoDB:
                          ┌────────────────────────────────────────────┐       transfers, cursors)
                          │  REST API (Express)                        │              ▲
                          │   GET /health           (cursor lag +      │              │
                          │                          poll-lag)         │──────────────┘
   client ◀───────────────│   GET /transfers?wallet=…&limit&skip       │      reads
                          │   GET /transfers/:hash  (hl OR evm hash)   │
                          └────────────────────────────────────────────┘

Key flow (one bridge)
---------------------
1. HyperCore  : sendAsset (spot→spot) to token system address  → ledger `send` delta
2. Ingestion  : detected as in-scope bridge → stored PENDING (hlTxHash, token, amount→wei, both addrs)
3. HyperEVM   : protocol emits a system tx (ERC20 transfer / native value) crediting the recipient
4. Resolution : finds that system tx in the record's block window, matches the 4-tuple,
                stores the canonical evmTxHash (+ official audit hash, block, time) → MATCHED
```

### Layout

```
src/
  domain/       pure logic (no I/O): systemAddress, bridge, decimals, calldata,
                canonicalHash, cursor, matcher   ← fully unit-tested
  registry/     tokenRegistry (spotMeta cache, refresh-on-miss)
  clients/      httpRetry, hyperliquidClient, evmRpc (JSON-RPC)
  resolver/     blockWindow, systemTxs/blockScan resolvers, evmResolver (probe+fallback)
  persistence/  Typegoose models + repositories (transfers, cursors)
  pipeline/     ingestion (cursor paging), resolution (window → match → persist)
  rest/         Express app, routes, error middleware
  worker.ts     ingest+resolve loop, per-wallet isolation, graceful shutdown
  api.ts        REST entrypoint
```

`domain/` is pure and synchronous so the hard logic is testable with zero infrastructure; I/O lives at the edges. The worker and API are separate processes sharing only MongoDB.

## Scope & limitations

In scope: `sendAsset` spot → spot bridges (incl. native HYPE) for the configured wallets, backfill + live tail.

Out of scope / next steps:

- **Legacy `spotTransfer` bridges** and **perp-sourced sends** — excluded by the exact-match-to-`sendAsset` scope.
- **HyperEVM → HyperCore** (reverse direction).
- **`coreReceiveWithData` system txs.** Some HyperEVM system txs use the `coreReceiveWithData` selector (`0x6ddde35e`) instead of a standard ERC20 `transfer` / native value; the resolver matches only the latter, so a `sendAsset` whose EVM side is `coreReceiveWithData` settles `unresolved`. It's indistinguishable from a normal credit at ingestion (the selector only appears EVM-side), so it's an expected cause of `unresolved`.
- **Collision pairing.** When a wallet bridges the _same token+amount_ more than once into one block window the candidates are indistinguishable: the match is always correct **in substance** (token, amount, recipient, block) and each EVM tx is consumed once — only the exact `hlTxHash ↔ evmTxHash` pairing within the tie is non-causal, so it's assigned deterministically (restart-stable) and flagged `ambiguousMatch` (best-effort on that one field). Not present in the seed data.
- **Backfill throughput** is bound by Hyperliquid `/info` rate limits (429): a from-genesis backfill (`FROM_TIME_DEFAULT=0`) across active wallets is slow on the public endpoint — which is why the default starts from a recent fixed date for a fast first run. Widen the window via `FROM_TIME_DEFAULT` and/or point at a private RPC with higher limits.
- **≥ 2000 ledger rows sharing one millisecond** is an unhandled API-pagination edge (not realistic for a single wallet).
- **`unresolved` is terminal.** A record reaches `unresolved` only after a complete search found no match `RESOLVE_MAX_ATTEMPTS` times, or if its persisted amount is corrupt (retired immediately); a transient RPC outage aborts the cycle instead, so it never wrongly retires valid records. Nothing revives an `unresolved` record automatically (`$setOnInsert` makes re-ingesting the same `hlTxHash` a no-op), so recovery is a manual operation — reset its `status` to `pending`, clear `evmTxHash`, and reset `resolveAttempts` to `0` (clearing `evmTxHash` matters: otherwise the resolver excludes the record's own stale hash from its candidates and it never re-resolves), or delete and re-ingest. A requeue/repair endpoint would be the next step.
- **EVM reorgs** don't apply: HyperEVM shares HyperCore's single (HyperBFT) consensus — EVM blocks are produced as part of Core blocks — so it doesn't reorg independently, and finalized system txs are stable. No reorg handling is needed.
- **Single-instance**: horizontal scaling would need cursor locking.
- **`/health` reads Mongo.** `/health` reports per-wallet cursor lag, so it queries the DB and returns `500` if Mongo is unreachable. For an orchestrator probe it would be cleaner to split a DB-free liveness check (`/health`) from a readiness check that includes DB and cursor state (`/ready`).
- **Index management**: the worker owns the schema and runs `TransferModel.syncIndexes()` on startup (which can drop indexes not declared in the model); the read-only API uses additive `createIndexes()`. A dedicated migration step would be the next step for zero-downtime index changes on a shared cluster.
- Live-tail latency could be reduced with websocket subscriptions instead of polling.
