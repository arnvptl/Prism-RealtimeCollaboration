# syntax=docker/dockerfile:1
# Build context: repository root (docker build -f apps/web/Dockerfile .)
# Runtime image serves the Vite build through NGINX, which also reverse-proxies
# /api/ -> api:4000 and /ws/ -> ws-gateway-{1,2}:4001 (see infra/nginx/nginx.conf).

FROM node:22-alpine AS builder
WORKDIR /app

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@11.20.0 --activate

# Manifests first for layer caching. No pnpm-lock.yaml is committed yet, so
# installs always use --no-frozen-lockfile.
COPY package.json pnpm-workspace.yaml ./
COPY packages/crdt-core/package.json packages/crdt-core/
COPY packages/shared/package.json packages/shared/
COPY packages/backend-core/package.json packages/backend-core/
COPY apps/api/package.json apps/api/
COPY apps/ws-gateway/package.json apps/ws-gateway/
COPY apps/web/package.json apps/web/
RUN pnpm install --no-frozen-lockfile

COPY . .
RUN pnpm --filter @collab/web build

FROM nginx:1.27-alpine AS runtime

COPY apps/web/dist /usr/share/nginx/html
COPY infra/nginx/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80
# Default nginx image CMD: nginx -g 'daemon off;'
