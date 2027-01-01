# ws-gateway integration tests

These tests start **real** gateway replicas in-process (`createGateway(config)` from `src/gateway.ts`)
and wire them to real backing services:

| Service | Used for | Local default |
| --- | --- | --- |
| PostgreSQL | documents, permissions, `document_updates`, `snapshots`, `schema_migrations` | `postgres://collab:collab@localhost:5432/collab_test` |
| Redis 7 (Pub/Sub) | cross-replica update/awareness fan-out and `document-restored` control events | `redis://localhost:6379` |
| S3-compatible storage (MinIO) | snapshot blobs under `documents/{docId}/snapshots/v{version}.bin` | `http://localhost:9000`, bucket `collab-snapshots` |

Each replica gets an ephemeral port (`PORT=0`), a random 36-character `INSTANCE_ID`, its own pg
`Pool`, its own Redis publisher + pattern subscriber and its own S3 client — the same code path
`src/server.ts` runs in production.

## Required environment

Nothing is required if the services run at the defaults above. Override with:

| Variable | Default in tests | Notes |
| --- | --- | --- |
| `TEST_DATABASE_URL` | — | Takes precedence over `DATABASE_URL`, then `postgres://collab:collab@localhost:5432/collab_test`. |
| `DATABASE_URL` | — | Fallback for `TEST_DATABASE_URL`. |
| `REDIS_URL` | `redis://localhost:6379` | |
| `S3_ENDPOINT` | `http://localhost:9000` | |
| `S3_REGION` | `us-east-1` | |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | `minioadmin` / `minioadmin` | |
| `S3_BUCKET` | `collab-snapshots` | Created automatically by the harness (`ensureBucket()`) if missing. |
| `S3_FORCE_PATH_STYLE` | `true` | Must be `true` or `false`; required for MinIO. |

The harness resolves S3 settings once with `loadS3Config(process.env)` and pins them into the
env passed to every gateway, so the test process and its gateways always share one bucket.
JWT settings (`JWT_SECRET`, `JWT_ISSUER`, `JWT_AUDIENCE`), `SNAPSHOT_*` thresholds and
`WS_*` limits are pinned per gateway (`startGateway(harness, overrides)`); overrides may replace
or remove (`undefined`) any variable.

## Safety guard: `_test` database

`resolveTestDatabaseUrl()` / `assertTestDatabase()` refuse to run unless the database name
(the URL path) ends with `_test`. The harness **truncates** `document_updates`, `snapshots`,
`document_permissions`, `documents` and `users` before every test, so pointing it at a real
database would destroy data.

## Migrations

`runMigrations()` reuses the API's SQL files in `apps/api/migrations/*.sql` (read-only) and
mirrors `apps/api/src/migrate.ts`:

- session advisory lock `hashtext('collab_schema_migrations')` so concurrent runners serialize;
- `schema_migrations(version, checksum, applied_at)` bookkeeping with SHA-256 checksums
  (editing an already-applied migration is a hard error);
- one transaction per pending migration.

Because the bookkeeping table is shared, this suite can run against the same `collab_test`
database as the API integration suite (the root `pnpm test:integration` runs API first, then
this suite). It does **not** drop or recreate the schema.

The API suite recreates the `public` schema at its start, so do not run both suites
simultaneously against the same database.

## Running

```bash
# From the repo root: start only the backing services (and the bucket init job)
docker compose up -d postgres redis minio minio-init

# Create the disposable database once
docker compose exec postgres createdb -U collab collab_test

# Run only the gateway integration suite
pnpm --filter @collab/ws-gateway test:integration

# Or run the full integration script (API suite, then gateway suite)
pnpm test:integration
```

PowerShell equivalent of the env overrides:

```powershell
$env:TEST_DATABASE_URL = 'postgres://collab:collab@localhost:5432/collab_test'
$env:REDIS_URL = 'redis://localhost:6379'
$env:S3_ENDPOINT = 'http://localhost:9000'
pnpm --filter @collab/ws-gateway test:integration
```

Vitest is configured with `fileParallelism: false` (test files run sequentially against the
shared services) and 30 s test/hook timeouts (`vitest.integration.config.ts`).

## What is covered

### `protocol.test.ts`

Gateway replica + real WebSocket client (`ws` + `yjs` + `y-protocols`):

- **Auth (4001 `invalid_token`)** — missing, malformed, wrong-secret, wrong-issuer,
  wrong-audience, expired and non-UUID-subject tokens; metric
  `ws_connections_rejected_total{reason="invalid_token"}`.
- **Authorization (4003 `forbidden`)** — outsider, unknown user id, unknown document UUID and
  non-UUID document id; metric `...{reason="forbidden"}`.
- **Sync** — owner + editor edits converge through the gateway and are appended as
  gzip deltas (seq 1, 2); a viewer receives state and history but its step2/update frames are
  dropped before Yjs (verified by ordering a PING echo after the write and checking the DB).
- **Awareness** — presence relayed to peers, sent to late joiners, answered on
  `QUERY_AWARENESS`, removed on disconnect, never persisted or applied to the `Y.Doc`.
- **Framing** — PING echoed byte-for-byte (text and arbitrary binary payloads); malformed
  frames (empty, truncated sync/awareness, bad step2 length, unknown type) and text frames are
  ignored without dropping the connection; message metrics.
- **Rate limit** — token bucket (`WS_RATE_LIMIT_BURST=4`, `WS_RATE_LIMIT_PER_SEC=1`) closes
  with 1008 `rate_limit_exceeded` and counts `...{reason="rate_limited"}`.
- **HTTP** — `/healthz`, `/readyz`, `/metrics` (content type, metric names, initial gauge 0),
  404 JSON for unknown paths, HTTP 404 for upgrades outside `/ws/{docId}`, and the
  `websocket_active_connections` gauge tracking join → close.

### `persistence.test.ts`

Two gateway replicas sharing Postgres, Redis and MinIO:

- **Cross-replica fan-out** — edits and awareness travel both ways through Redis; echo
  prevention leaves exactly one delta per edit with global seq 1 then 2; a fresh join reloads
  state; disconnect clears remote presence. Fan-out latency is measured on one clock with a
  generous 250 ms budget (logged via `console.info`).
- **Threshold compaction** — `SNAPSHOT_UPDATE_THRESHOLD=5`: after 5 edits a snapshot row
  (`version 1`, `epoch 0`, `update_count 5`, `state_vector`, `content_sha256`), matching S3
  object, `compacted_seq = 5` and zero remaining deltas exist; the next edit is stored as a
  gzip delta with seq 6 that applies on top of the snapshot; a brand-new replica restarts,
  rebuilds from snapshot + delta and continues at seq 7.
- **Idle compaction + eviction** — `SNAPSHOT_IDLE_MS=300`: after the last client disconnects
  the room compacts (`update_count 1`), is evicted from the registry, deltas are deleted, and
  a reconnect reloads the content from the snapshot into a fresh room.
- **Restore control plane** — after a snapshot exists, the test mirrors the REST API's restore
  transaction (`simulateRestore`, same SQL shape as `apps/api/src/services/restore.ts`:
  advisory lock, checksum verify, new version/epoch, reset counters, delete deltas) and
  publishes `document-restored` on `doc-ctrl:{docId}`. Connected clients on the stale room are
  closed with 4010 `document_restored`, the room leaves the registry, an old-epoch
  `APPEND_DELTA_SQL` updates zero rows (fenced), and a reconnect sees the restored content in
  epoch 1 with new edits starting at seq 1.

## Notes and caveats

- The idle-compaction test uses a 300 ms timer. It only asserts that the edit was persisted
  (`update_seq = 1`) before disconnecting; compaction itself may validly happen either while
  the client is still connected (the timer does not require an empty room) or right after it
  disconnects. Eviction only happens once the room is empty.
- `cleanup` runs after every test: open `TestClient`s are terminated (and their `Y.Doc` /
  awareness intervals destroyed), then every started gateway is stopped (rooms closed with
  1001 `server_shutdown`, queues flushed, Redis and pg pools closed). `afterAll` ends the
  harness pool.
- Redis Pub/Sub channels (`doc:*`, `doc-ctrl:*`) are not flushed between tests, and Redis
  database indexes are shared with any other user of the same Redis. Other replicas still
  subscribed to these channels only react to rooms they currently hold, and each test uses
  fresh document/user UUIDs, so leftover messages are ignored.
- Tests intentionally rely on real timers, real sockets and real storage; the suite is meant
  for the local/CI integration stage, not for `pnpm test` (unit tests use no external
  services).
