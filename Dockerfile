# syntax=docker/dockerfile:1
# Base image pinned by digest (supply-chain hardening). Debian bookworm (glibc),
# not Alpine, for native-module compatibility.
FROM node:24-bookworm-slim@sha256:242549cd46785b480c832479a730f4f2a20865d61ea2e404fdb2a5c3d3b73ecf AS builder
WORKDIR /app
# Install with the committed lockfile (npm ci fails on drift).
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim@sha256:242549cd46785b480c832479a730f4f2a20865d61ea2e404fdb2a5c3d3b73ecf AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
USER node
# Default to the worker; docker-compose overrides the command for the API service.
CMD ["node", "dist/worker.js"]
