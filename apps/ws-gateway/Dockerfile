# syntax=docker/dockerfile:1
# Build context: repository root (docker build -f apps/ws-gateway/Dockerfile .)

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
RUN pnpm --filter @collab/ws-gateway build

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

# Preserve the workspace directory layout so pnpm symlinks in
# apps/ws-gateway/node_modules resolve against /app/node_modules/.pnpm.
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/ws-gateway/node_modules ./apps/ws-gateway/node_modules
COPY --from=builder /app/apps/ws-gateway/dist ./apps/ws-gateway/dist
COPY --from=builder /app/apps/ws-gateway/package.json ./apps/ws-gateway/package.json

WORKDIR /app/apps/ws-gateway
ENV PORT=4001
ENV HOST=0.0.0.0
EXPOSE 4001

USER node
CMD ["node", "dist/server.js"]
