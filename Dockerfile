# syntax=docker/dockerfile:1.7

# Pinned by digest for reproducibility (Node 22 LTS baseline); the tag is kept
# alongside the digest for readability — the digest is what's enforced.

# ---- build stage ----
FROM node:22.11.0-alpine@sha256:b64ced2e7cd0a4816699fe308ce6e8a08ccba463c757c00c14cd372e3d2c763e AS build
WORKDIR /app

# Install deps (cached layer)
COPY package.json package-lock.json* ./
RUN npm ci

# Compile TS → JS
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Prune dev deps for the runtime stage
RUN npm prune --omit=dev

# ---- runtime stage ----
FROM node:22.11.0-alpine@sha256:b64ced2e7cd0a4816699fe308ce6e8a08ccba463c757c00c14cd372e3d2c763e AS runtime
WORKDIR /app

ARG GIT_SHA=unknown
ARG BUILD_TS=unknown
ENV GIT_SHA=${GIT_SHA}
ENV BUILD_TS=${BUILD_TS}
ENV NODE_ENV=production

# Non-root
RUN addgroup -S app && adduser -S app -G app
USER app

COPY --from=build --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --from=build --chown=app:app /app/package.json ./package.json

# Two entrypoints share one image; the compose service picks which to run.
# Worker: node dist/bin/worker.js
# API:    node dist/bin/api.js
CMD ["node", "dist/bin/api.js"]
