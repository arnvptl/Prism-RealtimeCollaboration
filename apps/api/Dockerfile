# syntax=docker/dockerfile:1
# Build context: repository root (docker build -f apps/api/Dockerfile .)

FROM node:22-alpine AS builder
WORKDIR /app

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@11.20.0 --activate

# Copy only workspace manifests first so dependency installation is cached
# independently of source changes. There is no committed pnpm-lock.yaml, so
# every install must pass --no-frozen-lockfile.
COPY package.json pnpm-workspace.yaml ./
COPY packages/crdt-core/package.json packages/crdt-core/
COPY packages/shared/package.json packages/shared/
COPY packages/backend-core/package.json packages/backend-core/
COPY apps/api/package.json apps/api/
COPY apps/ws-gateway/package.json apps/ws-gateway/
COPY apps/web/package.json apps/web/
RUN pnpm install --no-frozen-lockfile

# COPY . . respects .dockerignore: workspace node_modules and dist folders are
# excluded, so the install above is preserved.
COPY . .
RUN pnpm --filter @collab/api build

FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

# Preserve the workspace directory layout so pnpm symlinks in
# apps/api/node_modules (which point at ../../../node_modules/.pnpm/...) resolve.
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder /app/apps/api/dist ./apps/api/dist
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder /app/apps/api/migrations ./apps/api/migrations

WORKDIR /app/apps/api
ENV MIGRATIONS_DIR=/app/apps/api/migrations
ENV PORT=4000
ENV HOST=0.0.0.0
EXPOSE 4000

USER node
CMD ["node", "dist/server.js"]
