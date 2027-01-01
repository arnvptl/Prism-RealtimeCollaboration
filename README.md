# Prism — Real-Time Collaborative Document Editor

Prism is an offline-first collaborative rich-text editor built as a small distributed system. Multiple people write in the same document at once, see each other's live cursors, keep editing through network partitions, and can inspect and restore earlier versions — while stateless WebSocket gateways, Redis Pub/Sub, PostgreSQL and S3-compatible object storage keep every replica in sync.

The interface direction is **Liquid Glass + Spatial UI**: translucent, specular-edged glass panels floating at distinct depths over a deep ambient light field, with the document itself resting at the front as a single warm sheet of paper.

---

## Table of contents

1. [Design gallery](#design-gallery)
2. [Features](#features)
3. [Architecture](#architecture)
4. [Repository layout](#repository-layout)
5. [Prerequisites](#prerequisites)
6. [Quick start (Docker Compose)](#quick-start-docker-compose)
7. [Environment variables](#environment-variables)
8. [Local development](#local-development)
9. [Testing](#testing)
10. [Load testing with k6](#load-testing-with-k6)
11. [How the hard parts work](#how-the-hard-parts-work)
12. [REST API reference](#rest-api-reference)
13. [WebSocket protocol & database schema](#websocket-protocol--database-schema)
14. [Metrics & operations](#metrics--operations)
15. [Troubleshooting](#troubleshooting)
16. [Architecture decision records](#architecture-decision-records)

---

## Design gallery

The [`images/`](images/README.md) folder contains the Liquid Glass + Spatial UI concept screens for Prism, with a self-contained HTML prototype (`code.html`) and a rendered screenshot (`screen.png`) for every screen. See [`images/README.md`](images/README.md) for the full design notes.

### Auth — "Write together in light."

A floating glass credential card sits on the left over an ambient iridescent scene; a preview of the editor and live presence floats on the right.

![Prism auth screen — glass sign-in card with ambient spatial background](images/prism_auth/screen.png)

### Documents dashboard — "Your spatial library"

Everything is a floating glass surface: quick-create pill, filter tabs, presence chips and document cards showing role, collaborators and version number.

![Prism documents dashboard — floating glass document cards over a deep indigo background](images/prism_documents_dashboard/screen.png)

### Editor — the sheet of paper in space

The document is a warm, opaque sheet elevated above the glass chrome. A floating title/status bar (sync state, saved indicator, collaborator avatars, offline toggle) hangs above it; a vertical formatting toolbar docks on the left; history and share actions float at the bottom; colored carets with glass name tags show collaborators inside the text.

![Prism editor — warm paper document floating above glass toolbars with live collaborator cursors](images/prism_editor/screen.png)

### Share panel — access & permissions

A glass side sheet with role filtering (Owner controls / Viewer preview), an invite-by-email row with an Editor/Viewer selector, and the collaborator list with per-person role chips and remove controls. Viewers see a read-only notice instead of invite controls.

![Prism share panel — translucent permissions sheet with collaborator roles and invite form](images/prism_share_panel/screen.png)

### Version history — a spatial timeline

Snapshots recede in depth along a luminous timeline; the focused snapshot lifts forward with a brighter glass rim and opens a live preview, with a one-click **Restore**.

![Prism version history — glass timeline drawer with snapshot versions and restore actions](images/prism_version_history/screen.png)

### Mobile editor

The paper canvas runs edge to edge with a condensed top status pill and a floating glass bottom dock for formatting, history and sharing.

<img src="images/prism_mobile_editor/screen.png" alt="Prism mobile editor — full-bleed document with floating glass top bar and bottom dock" width="340" />

### Design language

| Token | Value | Use |
| --- | --- | --- |
| Space base | `#06070F` → `#0B0E24` | Ambient background, deep indigo/midnight |
| Glass surface | white at 6–14% opacity + backdrop blur | Panels, toolbars, pills, sheets |
| Specular rim | white at 25–40% opacity, 1px top edge | Glass edge highlights and inner refraction |
| Primary accent | `#6EE7FF` → `#4F7CFF` | Active controls, focus rings, timeline glow |
| Secondary accents | `#A78BFA` violet, `#FF8A6B` coral | Presence tags, ambient light orbs |
| Paper | `#F7F6F2` with ink `#16181D` | The only opaque, bright surface — the document |
| Display / body / code | Fraunces · Inter · JetBrains Mono | Editorial serif titles, geometric UI sans, monospace metadata |
| Radii | 24–32px panels, full pills | Continuous-corner shapes throughout |
| Motion | lift + brighten + blur-in, spring drawers | Glass responds physically to hover and pointer |

---

## Features

- **Real-time collaborative editing** — Tiptap 3 + Yjs CRDT; concurrent edits from any number of clients converge deterministically without locks.
- **Live presence** — Yjs Awareness powers colored carets, selections, names and avatars; presence is throttled to 50 ms and never stored in the document or database.
- **Offline-first** — `y-indexeddb` persists the local Yjs document across reloads; `y-websocket` reconnects and exchanges state vectors, merging offline work byte-for-byte with the server state.
- **Stateless WebSocket gateways** — any socket can land on any replica behind NGINX. Replicas exchange updates and awareness through Redis Pub/Sub with instance-ID echo prevention.
- **Secure by default** — JWT (HS256) authentication during WebSocket upgrade, per-document role authorization (`owner` / `editor` / `viewer`), read-only enforcement for viewers, per-connection token-bucket rate limiting (100 msg/s) and a 1 MiB payload cap.
- **Durable binary persistence** — every accepted update is gzip-compressed and appended to PostgreSQL with a monotonic per-document sequence; no per-keystroke relational rows.
- **Automatic snapshot compaction** — every 1,000 updates or 60 seconds of idle time a gateway writes a full `Y.encodeStateAsUpdate` snapshot to S3/MinIO, records its metadata and SHA-256 in PostgreSQL, advances `compacted_seq` and deletes covered deltas — atomically, under a per-document advisory lock.
- **Version history & restore** — members can browse snapshots newest-first; owners and editors can restore any version. Restore rotates the document epoch, clears old deltas, closes stale rooms with close code `4010`, and reloads clients from the restored state.
- **Sharing & permissions** — owners invite collaborators by email as editor or viewer, change roles and revoke access.
- **Observability** — Prometheus metrics for active connections, Yjs update sizes and sync broadcast latency; `/healthz`, `/readyz` and `/metrics` on every gateway.
- **Fully containerized** — multi-stage Dockerfiles, a complete Compose stack (2 gateways behind NGINX, PostgreSQL, Redis, MinIO) and GitHub Actions CI.

---

## Architecture

```text
                        ┌────────────────────────────────────────────────────────────┐
   Browser A (Tiptap)   │                     Browser B (Tiptap)                      │
   Y.Doc + y-indexeddb  │                     Y.Doc + y-indexeddb                     │
   y-websocket          │                     y-websocket                              │
                        └───────────────┬──────────────────────┬─────────────────────┘
                                        │ /api/  (JSON)        │ /ws/{docId}?token=JWT
                                        ▼                      ▼
                               ┌───────────────────────────────────────────┐
                               │            NGINX  :8080 (web)             │
                               │  static SPA · /api/ · /ws/ · /healthz     │
                               └───────┬───────────────────────┬───────────┘
                                       │                       │ round-robin, no sticky sessions
                                       ▼                       ▼
                          ┌─────────────────────┐   ┌──────────────────────┐   ┌──────────────────────┐
                          │   REST API  :4000   │   │  ws-gateway-1 :4001  │   │  ws-gateway-2 :4001  │
                          │  Express 5 + jose   │   │  INSTANCE_ID=1111…   │   │  INSTANCE_ID=2222…   │
                          └──┬──────┬──────┬────┘   └───────┬──────┬───────┘   └───────┬──────┬───────┘
                             │      │      │                │      │                   │      │
              ┌──────────────┘      │      └────────────────┼──────┼───────────────────┘      │
              ▼                     ▼                       ▼      ▼                          ▼
      ┌───────────────┐     ┌───────────────┐        ┌────────────────────────────┐
      │ PostgreSQL 16 │     │  MinIO / S3   │        │   Redis 7 Pub/Sub          │
      │ users, docs,  │     │ snapshots at  │        │ doc:{docId}      data      │
      │ perms, deltas,│     │ documents/    │        │ doc-ctrl:{docId} control   │
      │ snapshots     │     │ {doc}/snapshots│       └────────────────────────────┘
      └───────────────┘     └───────────────┘
```

### Request flows

| Flow | Path |
| --- | --- |
| Auth | `POST /api/auth/register` / `login` → HS256 JWT (1 h default). REST calls use `Authorization: Bearer`; WS uses `?token=<jwt>`. |
| Live edit | Client → gateway → `Y.applyUpdate` → broadcast to local sockets → append gzip delta to `document_updates` (Postgres assigns `seq`) → publish `doc:{docId}` → other replica applies with `REMOTE_ORIGIN`, broadcasts locally, and does **not** re-persist or re-publish. |
| Cursors | Awareness updates → room `Awareness` → broadcast locally + publish `doc:{docId}` (`kind: 'awareness'`) → remote replicas apply + broadcast locally. Never persisted, never in `Y.Doc`. |
| Offline edit | `y-indexeddb` persists the local `Y.Doc`; on reconnect `y-websocket` exchanges sync step 1/2 and merges via Yjs CRDT rules. |
| Compaction | Every 1,000 updates (`SNAPSHOT_UPDATE_THRESHOLD`) or after 60 s idle (`SNAPSHOT_IDLE_MS`), a gateway writes `Y.encodeStateAsUpdate(doc)` to S3, inserts a `snapshots` row, advances `documents.compacted_seq` and deletes covered deltas — all in one transaction under a per-document advisory lock. |
| Restore | `POST /api/documents/:id/restore { version }` → copies the snapshot bytes to a new version in `epoch + 1`, resets sequence counters, clears deltas, commits, then publishes `document-restored` on `doc-ctrl:{docId}`. Gateways evict stale rooms and close sockets with `4010`; clients wipe IndexedDB and resync. |

### Tech stack

| Layer | Technology |
| --- | --- |
| Client | React 19, Vite 8, Tiptap 3, `y-websocket`, `y-indexeddb`, `y-protocols/awareness`, plain CSS design system |
| CRDT | Yjs 13 (`y-protocols` sync + awareness, `lib0` encoding) |
| API | Node.js 22, Express 5, `pg`, `jose` (HS256 JWT), `zod` 4, `redis`, `@aws-sdk/client-s3`, `helmet`, `cors` |
| WebSocket gateways | Node.js 22, `ws`, `y-protocols`, `redis`, `pg`, `prom-client`, `jose` |
| Storage | PostgreSQL 16, Redis 7 (Pub/Sub), MinIO / S3-compatible object storage |
| Edge | NGINX 1.27 (static SPA + reverse proxy) |
| Tooling | pnpm workspaces, TypeScript 5.9, tsup, Vitest, Playwright, k6, ESLint 9, Prettier |

---

## Repository layout

```text
.
├── apps/
│   ├── api/                    REST API (Express 5, pg, jose, redis, S3), SQL migrations, unit + integration tests
│   ├── ws-gateway/             Stateless WebSocket gateway (ws, y-protocols, Redis Pub/Sub, compaction), unit + integration tests
│   └── web/                    React + Vite + Tiptap client (y-websocket, y-indexeddb, Awareness, version history, sharing)
├── packages/
│   ├── crdt-core/              Yjs simulation + convergence tests (shuffled, duplicated, partitioned updates, awareness isolation)
│   ├── shared/                 Wire contracts: Zod schemas, DTOs, roles, WS close/message constants
│   └── backend-core/           Shared server code: Redis envelope, SQL, S3 snapshot store & keys
├── e2e/                        Playwright specs: two-browser offline merge, version history / restore
├── loadtest/                   k6 WebSocket benchmark (200 concurrent VUs) + usage notes
├── images/                     Liquid Glass + Spatial UI design screens (screenshots + HTML prototypes) — see images/README.md
├── infra/nginx/nginx.conf      Edge reverse proxy + static server config
├── docs/adr/                   Architecture decision records (CRDT vs OT, compaction & tombstones, benchmark RTT)
├── docker-compose.yml          Full local stack (Postgres, Redis, MinIO, API, 2 gateways, NGINX)
├── .env.example                Annotated environment variable reference
└── .github/workflows/ci.yml    Quality → integration → e2e, plus manual load test
```

---

## Prerequisites

| Tool | Version | Needed for |
| --- | --- | --- |
| Node.js | 22 LTS or newer | scripts, local dev, tests |
| pnpm | 11 (`corepack enable && corepack prepare pnpm@11.20.0 --activate`) | workspace install/scripts |
| Docker Engine + Compose v2 | recent | full stack, integration tests (Postgres/Redis/MinIO), e2e |
| k6 | optional, or the `grafana/k6` Docker image | load test only |

There is no committed `pnpm-lock.yaml` yet, so installs intentionally use `--no-frozen-lockfile`.

---

## Quick start (Docker Compose)

```bash
# 1. (Optional) create a .env with overrides; defaults work out of the box.
cp .env.example .env

# 2. Build images and start the whole stack.
docker compose up -d --build

# 3. Watch everything become healthy (the first build takes a minute or two).
docker compose ps

# 4. Open the app.
#    Web UI          http://localhost:8080
#    REST API        http://localhost:4000   (also proxied at http://localhost:8080/api)
#    MinIO console   http://localhost:9001   (minioadmin / minioadmin)
```

What starts:

| Service | Image / build | Host port | Notes |
| --- | --- | --- | --- |
| `postgres` | `postgres:16-alpine` | 5432 | db `collab`, user/password `collab` |
| `redis` | `redis:7-alpine` | 6379 | Pub/Sub only (persistence disabled) |
| `minio` | `minio/minio` | 9000, 9001 | S3 API + console |
| `minio-init` | `minio/mc` | — | creates bucket `collab-snapshots`, then exits |
| `api` | `apps/api/Dockerfile` | 4000 | runs SQL migrations on boot, then listens |
| `ws-gateway-1` / `ws-gateway-2` | `apps/ws-gateway/Dockerfile` | internal only | fixed `INSTANCE_ID` UUIDs for echo prevention |
| `web` | `apps/web/Dockerfile` → NGINX | **8080** | SPA + reverse proxy |

### First walkthrough

1. Open `http://localhost:8080`, click **Create account**, register (password ≥ 8 characters), and create a document from the documents dashboard.
2. Open the same document in a second browser or private window as a second user: open **Share**, enter the other user's email, grant `editor` or `viewer`, then sign in as that user and open the shared document. Colored carets appear; typing syncs live through whichever gateway each browser was assigned.
3. Click **Go offline**, type, then reconnect with **Reconnect** — the changes merge. Reloading while offline still shows your local edits (IndexedDB).
4. **History** lists snapshots newest-first. With the default thresholds a snapshot is written after 1,000 updates or 60 s of idle editing. For a quick demo use the accelerated command below.
5. **Restore** on any snapshot row: the server rotates the document epoch, the app wipes local state and reloads, and the restored version appears as a new snapshot.

**Accelerated snapshots (for demos and the e2e test):**

```bash
SNAPSHOT_UPDATE_THRESHOLD=10 SNAPSHOT_IDLE_MS=5000 docker compose up -d --build
```

PowerShell:

```powershell
$env:SNAPSHOT_UPDATE_THRESHOLD=10; $env:SNAPSHOT_IDLE_MS=5000; docker compose up -d --build
```

**Stop / reset:**

```bash
docker compose down       # stop containers, keep data
docker compose down -v    # also delete Postgres + MinIO volumes
```

---

## Environment variables

All variables have working defaults for the Compose stack. See [`.env.example`](.env.example) for the annotated list.

| Variable | Default | Used by | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | all | `production` in images |
| `PORT` / `HOST` | `4000`/`4001`, `0.0.0.0` | api / gateway | listen address |
| `DATABASE_URL` | — (required) | api, gateway | `postgres://collab:collab@postgres:5432/collab` in Compose |
| `REDIS_URL` | `redis://localhost:6379` | api, gateway | Pub/Sub endpoint |
| `JWT_SECRET` | — (required, ≥ 32 chars) | api, gateway | shared HS256 secret |
| `JWT_ISSUER` / `JWT_AUDIENCE` | `collab-editor` / `collab-api` | api, gateway | expected token claims |
| `JWT_TTL_SECONDS` | `3600` | api | access-token lifetime |
| `CORS_ORIGIN` | `http://localhost:5173,http://localhost:8080` | api | comma-separated allowed browser origins (or `*`) |
| `MIGRATIONS_DIR` | `<app>/migrations` | api | override SQL migrations folder (set in the API image) |
| `INSTANCE_ID` | random UUID | gateway | **36-char** replica id placed in Redis envelopes; Compose pins distinct UUIDs per replica |
| `SNAPSHOT_UPDATE_THRESHOLD` | `1000` | gateway | compact after this many durable updates since the last snapshot |
| `SNAPSHOT_IDLE_MS` | `60000` | gateway | compact (and allow eviction) after this much idle time |
| `WS_RATE_LIMIT_PER_SEC` | `100` | gateway | per-connection token-bucket refill rate |
| `WS_RATE_LIMIT_BURST` | `100` | gateway | token-bucket capacity |
| `WS_MAX_PAYLOAD_BYTES` | `1048576` | gateway | max inbound frame size (1 MiB) |
| `S3_ENDPOINT` | `http://localhost:9000` | api, gateway | `http://minio:9000` in Compose |
| `S3_REGION` | `us-east-1` | api, gateway | |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | `minioadmin` / `minioadmin` | api, gateway | |
| `S3_BUCKET` | `collab-snapshots` | api, gateway | created on boot if missing |
| `S3_FORCE_PATH_STYLE` | `true` | api, gateway | required for MinIO |
| `VITE_API_URL` | `/api` | web (build time) | override API base URL |
| `VITE_WS_URL` | `ws(s)://<host>/ws` | web (build time) | override gateway base URL |
| `TEST_DATABASE_URL` | `postgres://collab:collab@localhost:5432/collab_test` | integration tests | database name **must end with `_test`** |
| `E2E_BASE_URL` | `http://localhost:8080` | Playwright | base URL of the running stack |

---

## Local development

You still need Postgres, Redis and MinIO — Compose can provide just those:

```bash
# 1. Install workspace dependencies.
pnpm install --no-frozen-lockfile

# 2. Start backing services (and the minio-init bucket job).
docker compose up -d postgres redis minio minio-init
```

The API and gateway load a `.env` file from their working directory via Node's built-in `process.loadEnvFile()`. Copy the example once into each app (or export the variables in your shell):

```bash
cp .env.example apps/api/.env
cp .env.example apps/ws-gateway/.env
```

Then run the three processes in separate terminals:

```bash
pnpm --filter @collab/api dev          # tsx watch → http://localhost:4000 (runs migrations + ensures the bucket)
pnpm --filter @collab/ws-gateway dev   # tsx watch → ws://localhost:4001
pnpm --filter @collab/web dev          # Vite     → http://localhost:5173 (proxies /api → 4000 and /ws → 4001)
```

Useful scripts from the repo root:

```bash
pnpm typecheck        # tsc --noEmit in every workspace package
pnpm lint             # ESLint 9 flat config
pnpm test             # Vitest unit + CRDT convergence tests in all packages
pnpm build            # tsup (api, ws-gateway) + vite build (web)
pnpm format           # Prettier
pnpm test:integration # API + gateway integration suites (needs Postgres, Redis, MinIO)
pnpm test:e2e         # Playwright e2e (needs the running stack)
pnpm --filter @collab/api db:migrate   # apply SQL migrations only
```

To exercise cross-replica fan-out locally, start a second gateway on another port with a different `INSTANCE_ID`:

```bash
PORT=4002 INSTANCE_ID=22222222-2222-4222-8222-222222222222 pnpm --filter @collab/ws-gateway dev
```

---

## Testing

| Layer | Command | What it needs |
| --- | --- | --- |
| Unit + CRDT convergence | `pnpm test` | nothing external |
| Typecheck / lint | `pnpm typecheck && pnpm lint` | nothing external |
| Integration (API + gateway) | `pnpm test:integration` | Postgres, Redis, MinIO reachable at `TEST_DATABASE_URL` / `REDIS_URL` / `S3_ENDPOINT`; database name must end in `_test` (the suites recreate the schema) |
| End-to-end (Playwright) | `pnpm test:e2e` | running Compose stack with accelerated thresholds |
| Load test (k6) | `k6 run loadtest/ws-collab.js` | running Compose stack |

### 1. Unit + CRDT convergence tests (`pnpm test`)

- `packages/crdt-core/test/convergence.test.ts` — shuffled delivery orders, duplicated updates, 100 % duplicates, single replica, zero steps, network partitions + heal, anti-entropy diff counts, byte-for-byte canonical state, idempotent merge, late-joiner state-vector catch-up.
- `packages/crdt-core/test/corpus.test.ts` — incremental update logs replayed in reverse/shuffled/duplicated order and merged across a simulated offline partition.
- `packages/crdt-core/test/containers.test.ts` — `Y.Map`, `Y.Array`, `Y.Text`, `Y.XmlFragment` convergence, tombstones, state-vector diffs.
- `packages/crdt-core/test/awareness.test.ts` — proves Awareness state never mutates the `Y.Doc`, propagates across peers and is removed on disconnect.
- `packages/shared/test/contracts.test.ts` — Zod schemas, role helpers, close codes.
- `packages/backend-core/test/*` — Redis envelope round-trips (including echo-tag validation), S3 config, snapshot key formatting.
- `apps/api/test/unit/*` — scrypt hashing/verification, JWT signing/verification, config validation.
- `apps/ws-gateway/test/unit/*` — token bucket, config, metrics, path parsing, room protocol (sync, awareness, PING echo, viewer write drop, rate limit, malformed frames) and room-manager lifecycle (epoch invalidation, control events, idle eviction).

Because `Y.encodeStateAsUpdate` is deterministic for a given Yjs state (state-vector client ids and delete-set entries are sorted), tests assert **byte-for-byte equal canonical state** across replicas, not just equal text.

### 2. Integration tests (`pnpm test:integration`)

Starts with a disposable database whose name ends in `_test` (the API suite drops/recreates the `public` schema, so a guard refuses anything else). The root script runs the API suite first, then the gateway suite (which migrates the same database).

```bash
export TEST_DATABASE_URL=postgres://collab:collab@localhost:5432/collab_test
export REDIS_URL=redis://localhost:6379
export S3_ENDPOINT=http://localhost:9000
export S3_BUCKET=collab-snapshots
```

Create `collab_test` once in the Compose Postgres container:

```bash
docker compose exec postgres createdb -U collab collab_test
```

Coverage:

- **API:** registration / login / JWT edge cases, document CRUD, owner/editor/viewer permission matrix, snapshot listing and lookup, restore authorization, checksum verification, S3 failures (`502 snapshot_unavailable`), epoch fencing, migration idempotency and checksum enforcement.
- **Gateway:** in-process gateways wired to real Postgres, Redis and MinIO/S3, covering WebSocket auth (`4001`/`4003`), rate limiting (`1008`), viewer write rejection, y-websocket sync and PING echo, awareness relay without echo, delta persistence and compaction, cross-replica Redis fan-out, and the `document-restored` control event closing clients with `4010`.

### 3. End-to-end tests (Playwright)

```bash
# Compose with thresholds low enough that short edits produce snapshots.
SNAPSHOT_UPDATE_THRESHOLD=10 SNAPSHOT_IDLE_MS=5000 docker compose up -d --build

# First time only: install the browser used by the specs.
pnpm exec playwright install --with-deps chromium

# Run the specs against http://localhost:8080 (override with E2E_BASE_URL).
pnpm test:e2e
```

- `e2e/offline-merge.spec.ts` — two isolated browser contexts edit one document. Browser A is partitioned at the Yjs provider level, both sides type concurrently, A reloads while still offline (proving `y-indexeddb` persistence and identical local state digest), then A reconnects. Final assertions: identical SHA-256 digest of `Y.encodeStateAsUpdate` on both sides and identical text containing all three edits. The spec also checks that both peers observe 2 Awareness states.
- `e2e/version-history.spec.ts` — types enough characters to trigger two snapshots, opens the History drawer (polls every 1.5 s), restores the oldest snapshot, waits for the automatic wipe-and-reload, asserts the restored text contains only the first batch of edits, and checks that the restore created a new snapshot version higher than the previous maximum.

The web app exposes a small debug hook used by the specs: `window.__collab` with `getDocId()`, `getText()`, `getStateDigest()`, `getStatus()`, `setOffline(bool)`, `isOffline()`, `getAwarenessCount()`.

### 4. GitHub Actions (`.github/workflows/ci.yml`)

- **quality** (push/PR): install → typecheck → lint → unit/CRDT tests.
- **integration** (needs quality): Postgres + Redis service containers, MinIO via `docker run`, `pnpm test:integration`.
- **e2e** (needs quality): Compose stack built with `SNAPSHOT_UPDATE_THRESHOLD=10`, `SNAPSHOT_IDLE_MS=5000`, Playwright Chromium, report uploaded as an artifact, logs dumped on failure, stack torn down with volumes.
- **loadtest** (manual `workflow_dispatch` only): Compose stack + `grafana/k6` Docker image running `loadtest/ws-collab.js` against the NGINX edge.

---

## Load testing with k6

```bash
# Compose stack must be running on :8080.
k6 run loadtest/ws-collab.js

# Or via Docker (no local k6 install):
docker run --rm --add-host=host.docker.internal:host-gateway \
  -e API_URL=http://host.docker.internal:8080/api \
  -e WS_URL=ws://host.docker.internal:8080/ws \
  -i grafana/k6 run - < loadtest/ws-collab.js
```

The script registers one user and one document in `setup()`, then ramps to **200 concurrent WebSocket connections** (200 VUs) against that shared document; each VU performs a y-websocket sync step 1 handshake and exchanges application ping/pong frames for 8 seconds. See [`loadtest/README.md`](loadtest/README.md).

| Metric | Meaning | Threshold |
| --- | --- | --- |
| `ws_handshake_ms` | socket `open` → first sync response received | p(95) < 750 ms |
| `ws_sync_rtt_ms` | ping send → matching pong received | p(95) < 50 ms (local) |
| `ws_connect_errors` | failed/never-handshook connections | rate < 1 % |
| `ws_pongs_received` | echoed pings (guards against an empty RTT sample set) | count > 0 |

**Clock-skew safety:** both metrics are differences of `Date.now()` readings taken on the load generator's own clock. No server timestamp is ever subtracted from a client timestamp. The script imports `WebSocket` from `k6/websockets` and timers from `k6/timers` (`setTimeout`/`clearTimeout`); it never blocks inside message handlers. See `docs/adr/0003-websocket-benchmark-rtt.md`.

---

## How the hard parts work

### Offline-first convergence

- Each document is a `Y.Doc`; Tiptap's `Collaboration` extension binds to the `default` `XmlFragment`, and `y-indexeddb` (`IndexeddbPersistence('collab-doc-' + docId, ydoc)`) persists updates locally. Tiptap mounts only after IndexedDB has hydrated, so the editor never seeds the fragment before local state loads.
- While offline the Yjs provider is disconnected (`provider.disconnect()`); edits accumulate locally and are persisted to IndexedDB. On reconnect the peers exchange sync step 1 (state vectors) and sync step 2 (missing updates). Yjs merges concurrent edits deterministically; `getStateDigest()` hashes `Y.encodeStateAsUpdate(ydoc)` with SHA-256 and must match across peers.
- **Awareness is separate:** cursor positions, names and colors live in `y-protocols/awareness` and are relayed over the same WebSocket/Redis channels as ephemeral messages. They are never written to the `Y.Doc`, PostgreSQL or S3. Local cursor updates are coalesced with a leading + trailing 50 ms throttle, and the gateway clears awareness states of disconnected clients.
- Tiptap runs with undo/redo delegated to Yjs's collaboration history (`StarterKit.configure({ undoRedo: false })`), so undo works per-user without reverting teammates' edits.

### Stateless gateways + Redis Pub/Sub

- URL: `ws(s)://<host>/ws/{docId}?token=<jwt>`. The HTTP upgrade is completed first; invalid/missing/expired tokens are then closed with **`4001` `invalid_token`**, and authenticated users who are not a member of the document (or a document that does not exist) with **`4003` `forbidden`**.
- **Rate limiting:** every connection owns a token bucket (`WS_RATE_LIMIT_PER_SEC`, burst `WS_RATE_LIMIT_BURST`, default 100/100). Exceeding it closes the socket with **`1008` `rate_limit_exceeded`**. Frames larger than `WS_MAX_PAYLOAD_BYTES` are rejected by `ws` (`1009`).
- **Roles:** `owner`/`editor` can write; `viewer` may connect, run sync step 1 (read state), receive broadcasts and publish awareness, but any sync step 2 / update frame from a viewer is dropped before Yjs sees it.
- **Echo prevention:** each replica has a 36-char `INSTANCE_ID`. Data-plane messages on `doc:{docId}` are JSON envelopes holding base64 payloads tagged with `origin`; a replica ignores any envelope whose `origin` is its own id. Remote updates are applied with a dedicated `REMOTE_ORIGIN` so they are not re-persisted or re-published.
- **Ordering:** a replica publishes a local update to Redis only **after** PostgreSQL assigned its sequence number via `APPEND_DELTA_SQL`. PostgreSQL row locking guarantees commits receive monotonically increasing `seq`; remote replicas track contiguous `seq` and hold later ones in a pending set until gaps are filled.
- Rooms are created on first join, loaded from the latest snapshot plus deltas, and evicted after they become empty and the idle timer fires (compacting first if needed).
- **Restore control plane:** a committed restore publishes `{ type: 'document-restored', docId, epoch, snapshotVersion, restoredFromVersion, restoredBy }` on `doc-ctrl:{docId}`. Replicas invalidate any room with an older epoch and close its clients with **`4010`** (`document_restored` or `stale_epoch`). In-flight appends from the old epoch match zero rows in `APPEND_DELTA_SQL` and are discarded, so pre-restore edits can never be resurrected.

### Delta log and snapshot compaction

- Every accepted update is gzip-compressed and inserted into `document_updates (document_id, epoch, seq, update_data)` — never one SQL row per keystroke's Yjs operations.
- A room compacts when it has `SNAPSHOT_UPDATE_THRESHOLD` (default 1,000) contiguous durable updates not yet covered by a snapshot, or `SNAPSHOT_IDLE_MS` (default 60 s) after the last activity. Compaction runs in one transaction protected by `pg_advisory_xact_lock(hashtextextended(docId, 0))`:
  1. verify the room's epoch is still current;
  2. allocate `version = MAX(version) + 1`, write `Y.encodeStateAsUpdate(doc)` to `documents/{docId}/snapshots/v{version}.bin`;
  3. insert the `snapshots` row (`byte_size`, `update_count`, `state_vector`, `content_sha256`, …);
  4. advance `documents.compacted_seq` and delete covered deltas;
  5. commit. Any failure (S3, DB) rolls the whole thing back and the deltas remain.
- **Tombstones and stale offline clients:** compaction bounds the delta table and room-load time, while the snapshot still contains the full CRDT history metadata (item IDs, delete sets) that Yjs needs to integrate weeks-old offline edits. A stale client's sync step 1 is answered with a diff computed from the current in-memory doc (loaded from snapshot + recent deltas), so its edits merge normally. Snapshots are retained so every version in the history drawer stays restorable. Full reasoning: `docs/adr/0002-snapshot-compaction-and-tombstones.md`.

### Snapshot restore and epoch rotation

1. `POST /api/documents/:id/restore { version }` requires `owner` or `editor`.
2. Under the same per-document advisory lock, the API reads the target snapshot, fetches its bytes from S3 and verifies `content_sha256` (mismatch or missing object → `502 snapshot_unavailable`).
3. The bytes are stored under a new version key; a new `snapshots` row is inserted with `epoch = epoch + 1`, `restored_from = target.id`, `created_by = requester`.
4. `documents` is updated to `epoch + 1`, `update_seq = 0`, `compacted_seq = 0`, and all old `document_updates` rows are deleted.
5. After commit the API publishes the control event described above.
6. Clients receiving `4010` wipe local IndexedDB state and reload; the app re-opens the document (stored in `sessionStorage`) and syncs from the new epoch's snapshot.

---

## REST API reference

All endpoints are under `/api` (also reachable directly on the API container at `:4000`). Authenticated routes require `Authorization: Bearer <jwt>`. Errors use a stable envelope:

```json
{ "error": { "code": "document_not_found", "message": "Document not found", "details": [] } }
```

(`details` is present for validation errors.)

| Method & path | Auth | Body / params | Success | Notable errors |
| --- | --- | --- | --- | --- |
| `GET /healthz` | — | — | `200 {status:'ok'}` | — |
| `GET /readyz` | — | — | `200 {status:'ready'}` | `503 {status:'unavailable'}` when DB unreachable |
| `POST /api/auth/register` | — | `{email, password (8–128), displayName (1–80)}` | `201 {token, expiresAt, user}` | `400 validation_error`, `409 email_taken` |
| `POST /api/auth/login` | — | `{email, password}` | `200 {token, expiresAt, user}` | `400 validation_error`, `401 invalid_credentials` |
| `GET /api/auth/me` | Bearer | — | `200 {user}` | `401 unauthorized` |
| `GET /api/documents` | Bearer | — | `200 {documents}` (member docs, newest first) | `401` |
| `POST /api/documents` | Bearer | `{title (1–200)}` | `201 {document}` (creator becomes owner) | `400`, `401` |
| `GET /api/documents/:id` | Bearer | — | `200 {document}` (includes caller `role`) | `404 document_not_found` |
| `PATCH /api/documents/:id` | Bearer | `{title}` | `200 {document}` | `403 forbidden` (viewer), `404 document_not_found` |
| `DELETE /api/documents/:id` | Bearer | — | `204` | `403 forbidden` (not owner), `404 document_not_found` |
| `GET /api/documents/:id/permissions` | Bearer (member) | — | `200 {permissions}` (owner first) | `404 document_not_found` |
| `POST /api/documents/:id/permissions` | Bearer (owner) | `{email, role: 'editor' \| 'viewer'}` | `200 {permission}` (grants or changes role) | `403 forbidden`, `404 user_not_found`, `409 cannot_change_owner` |
| `DELETE /api/documents/:id/permissions/:userId` | Bearer (owner) | — | `204` | `409 cannot_remove_owner`, `404 not_found`, `403 forbidden` |
| `GET /api/documents/:id/snapshots` | Bearer (member) | — | `200 {snapshots}` (newest first) | `404 document_not_found` |
| `GET /api/documents/:id/snapshots/:version` | Bearer (member) | — | `200 {snapshot}` | `404 snapshot_not_found`, `400 validation_error` |
| `POST /api/documents/:id/restore` | Bearer (owner/editor) | `{version: integer ≥ 1}` | `200 {snapshot}` (the newly created snapshot) | `403 forbidden`, `404 snapshot_not_found`, `502 snapshot_unavailable` |

Access rules: non-members and nonexistent documents both return `404 document_not_found` (no existence oracle); members lacking the required role get `403 forbidden`. Emails are trimmed and lower-cased. Passwords are hashed with Node's built-in `scrypt` (`scrypt$N$r$p$salt$hash`, 16 KiB salt, 64-byte key) and never returned. Tokens are HS256 JWTs (`sub`, `email`, `iss`, `aud`, `iat`, `exp`).

Additional error codes: malformed JSON → `400 validation_error`, payload over 64 KiB → `413 payload_too_large`, unknown route → `404 not_found`, unexpected failure → `500 internal_error`.

---

## WebSocket protocol & database schema

### Protocol

- **Endpoint:** `/ws/{docId}?token=<jwt>` (NGINX on `:8080` load-balances across both gateways; direct gateway port is internal in Compose).
- **Frames:** binary, y-websocket / y-protocols compatible.

| First byte | Meaning | Client → gateway | Gateway → client |
| --- | --- | --- | --- |
| `0` (`SYNC`) | y-protocols sync; second byte `0` step 1, `1` step 2, `2` update | step 1 (state vector), step 2 (reply to server step 1), updates | server sends step 1 on join, step 2 in reply to step 1, updates for every applied change |
| `1` (`AWARENESS`) | y-protocols awareness update | allowed for every role | broadcasts of presence and cursor changes (+ current states on join) |
| `3` (`QUERY_AWARENESS`) | request all awareness states | allowed | awareness frame with every known state |
| `4` (`PING`) | application ping | any payload after the tag | **exact frame echoed back** (unicast; never persisted or broadcast; used by k6 RTT measurement) |

- **Close codes:**

| Code | Reason | When |
| --- | --- | --- |
| `4001` | `invalid_token` | missing/malformed/expired JWT (closed right after upgrade) |
| `4003` | `forbidden` | document missing or caller has no permission |
| `1008` | `rate_limit_exceeded` | per-connection token bucket exhausted |
| `1009` | (ws) | payload above `WS_MAX_PAYLOAD_BYTES` |
| `4010` | `document_restored` / `stale_epoch` | snapshot restored / epoch fence tripped — client must wipe local state and resync |
| `1001` | `room_evicted` / `server_shutdown` | room eviction or gateway shutdown; clients reconnect |
| `1011` | `persistence_failure` | durable append failed after retries |

- **Redis channels:**
  - `doc:{docId}` — data plane JSON: `{ v: 1, kind: 'doc-update', origin, seq, payload }` or `{ v: 1, kind: 'awareness', origin, payload }` with base64 payloads.
  - `doc-ctrl:{docId}` — control events: `{ type: 'document-restored', docId, epoch, snapshotVersion, restoredFromVersion, restoredBy }`.
  - Contracts live in `packages/backend-core/src/redis-channels.ts` and are shared by API and gateways.

### Database schema

- `users` — id, unique lower-case email, display_name, password_hash (scrypt), timestamps.
- `documents` — id, title, owner_id, `epoch`, `update_seq`, `compacted_seq`, timestamps. An `AFTER INSERT` trigger creates the owner's `document_permissions` row; a partial unique index guarantees one owner per document.
- `document_permissions` — `(document_id, user_id)` PK, role `owner|editor|viewer`, `granted_by`.
- `snapshots` — version (unique per document), epoch, `s3_key` (unique), byte_size, update_count, state_vector, `content_sha256` (64 hex chars), created_by, restored_from, created_at.
- `document_updates` — `(document_id, epoch, seq)` PK, gzip-compressed `update_data`, created_at. Covered rows are deleted by compaction; all rows for a document are deleted on restore.
- `schema_migrations` — applied migration filenames with SHA-256 checksums (editing an applied migration is a hard error; migrations run under a Postgres advisory lock so several API replicas can boot concurrently).

Migrations live in `apps/api/migrations/` (`001_init.sql`, `002_ws_persistence.sql`) and are applied automatically at API startup or via `pnpm --filter @collab/api db:migrate`.

---

## Metrics & operations

The gateway exposes Prometheus metrics on `GET :4001/metrics` (plus `/healthz` and `/readyz`). In Compose the gateway ports are internal; scrape them from inside the network or temporarily publish them.

| Metric | Type | Description |
| --- | --- | --- |
| `websocket_active_connections` | Gauge | authenticated connections currently joined to rooms on this replica |
| `yjs_update_size_bytes` | Histogram | byte size of every Yjs update processed (local decoded updates and remote Redis updates) |
| `sync_broadcast_latency_ms` | Histogram | time from receiving/applying an update until local fan-out has been dispatched (and, for local updates, persisted + published) |
| `ws_messages_total{type}` | Counter | frames by type (`sync`, `awareness`, `query_awareness`, `ping`, `unknown`) |
| `ws_connections_rejected_total{reason}` | Counter | failed upgrades/joins (`invalid_token`, `forbidden`, `rate_limited`, …) |
| `compaction_total` / `compaction_failures_total` | Counter | snapshot compactions succeeded / failed |

Operational signals for compaction health: backlog per document `documents.update_seq - documents.compacted_seq` and the row count of `document_updates`.

---

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| `docker compose up` waits on `api` / `ws-gateway-*` | Check `docker compose logs api` — usually a bad `JWT_SECRET` (< 32 chars) or Postgres not ready. Containers have healthchecks and retry loops; give the first build a minute. |
| `web` container is up but `/healthz` fails | NGINX resolves `api` / `ws-gateway-*` at startup. If you recreated only the API container and NGINX kept an old IP, run `docker compose restart web`. |
| Browser shows **Unauthorized** right after opening a document | The JWT expired or `JWT_SECRET` differs between API and gateways. Both must share the same secret; the client signs out on `4001`. |
| Browser shows **Forbidden** on a document | The signed-in user is not a member (permission revoked or different account). Close code `4003` is shown as a blocking message instead of reconnecting. |
| Connection drops while typing fast | Per-connection rate limit (`WS_RATE_LIMIT_PER_SEC`, default 100 msg/s) closes with `1008`. Raise the limit if you have a legitimate high-frequency client. |
| History always says “No snapshots yet” | Snapshots appear after `SNAPSHOT_UPDATE_THRESHOLD` updates or `SNAPSHOT_IDLE_MS` idle time. For demos restart with `SNAPSHOT_UPDATE_THRESHOLD=10 SNAPSHOT_IDLE_MS=5000`. |
| Restore returns `502 snapshot_unavailable` | MinIO/S3 object is missing or its bytes no longer match `content_sha256`. Check the `minio` container and bucket `collab-snapshots`. |
| `pnpm test:integration` refuses to run | The test database name must end in `_test`; create it first (`docker compose exec postgres createdb -U collab collab_test`). |
| e2e fails waiting for snapshots | Stack was started with default thresholds. Recreate with `SNAPSHOT_UPDATE_THRESHOLD=10 SNAPSHOT_IDLE_MS=5000 docker compose up -d --build`. |
| Playwright: browser not found | Run `pnpm exec playwright install --with-deps chromium` once. |
| MinIO healthcheck keeps restarting | The `minio/minio` image provides `mc ready local`; if your pinned image differs, replace the healthcheck with an HTTP probe against `http://localhost:9000/minio/health/live`. |
| `pnpm install` complains about a missing lockfile in Docker | Dockerfiles intentionally run `pnpm install --no-frozen-lockfile`; keep that flag until a lockfile is committed and the Dockerfiles are switched to `--frozen-lockfile`. |

---

## Architecture decision records

- [`docs/adr/0001-crdt-vs-ot.md`](docs/adr/0001-crdt-vs-ot.md) — why Yjs CRDTs instead of OT for offline-first, multi-replica editing.
- [`docs/adr/0002-snapshot-compaction-and-tombstones.md`](docs/adr/0002-snapshot-compaction-and-tombstones.md) — delta log + periodic S3 snapshots, bounded tombstones, stale offline clients, epoch-rotation restore.
- [`docs/adr/0003-websocket-benchmark-rtt.md`](docs/adr/0003-websocket-benchmark-rtt.md) — measuring WebSocket handshake and sync RTT with same-clock round trips (immune to clock skew) in k6.

### Design principles

1. **Awareness never enters `Y.Doc`** — presence lives in `y-protocols/awareness`, is throttled to 50 ms on the client, relayed ephemerally and cleared on disconnect.
2. **No per-keystroke relational rows** — updates are stored as gzip-compressed binary Yjs deltas, compacted into `Y.encodeStateAsUpdate` snapshots in S3.
3. **Auth at upgrade, least privilege, rate limits** — JWT verification with `4001`/`4003` close codes, role checks including read-only viewer enforcement, and a 100 msg/s token bucket per connection.
4. **Stateless replicas with echo-safe Pub/Sub** — every Redis envelope carries the publisher's instance id; replicas ignore their own messages and apply remote updates under `REMOTE_ORIGIN`.
5. **Measure round trips on one clock** — the k6 benchmark exchanges nonce-tagged ping/pong frames; no metric subtracts timestamps across machines.
