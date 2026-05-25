# hl-indexer

Chain-wide indexer for HyperCore → HyperEVM `sendAsset` bridges.
EVM-first detection (tail HyperEVM archive) with backward HL Core
enrichment.

> **Status:** in development. Full run instructions land with the
> Docker / Compose work later in the build.

## Quick start (once the implementation lands)

```sh
cp .env.example .env
docker compose up --build
```

- REST API on `http://localhost:3000` (`/transfers`, `/transfer/:hash`,
  `/healthz`, `/watchlist`, `/metrics`).
- Worker `/metrics` on `:3001` (Compose-internal only).

## Local development

```sh
npm install
npm run typecheck
npm test
npm run lint
```

## Layout

- `src/bin/` — process entrypoints (worker, api)
- `src/domain/` — pure logic (no I/O)
- `src/clients/` — RPC + HL info wrappers
- `src/repositories/` — Mongo via Typegoose
- `src/services/` — orchestration loops
- `src/api/` — Express routes + zod validators
- `test/` — vitest specs (mirrors `src/`)
