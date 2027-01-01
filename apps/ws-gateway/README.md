# @collab/ws-gateway

Stateless WebSocket gateway for the collaborative editor. Each replica terminates
`/ws/{docId}` connections, authenticates the JWT access token supplied as the
`token` query parameter during the WebSocket upgrade, syncs Yjs documents and awareness over the
binary protocol from `@collab/shared`, fans updates out through Redis Pub/Sub
(`doc:{docId}`), and persists gzip deltas / compacts snapshots into PostgreSQL
and S3. Replicas share nothing in memory; any client may reconnect to any
replica.

## Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `dev` | `tsx watch src/server.ts` | Local development with reload (loads `.env` when present). |
| `build` | `tsup` | Bundle `src/server.ts` and `src/index.ts` into `dist/`. |
| `start` | `node dist/server.js` | Run the built server. |
| `typecheck` | `tsc --noEmit` | Static type check. |
| `test` | `vitest run` | Unit tests (`test/unit/`), no external services. |
| `test:integration` | `vitest run --config vitest.integration.config.ts` | In-process integration tests against real Postgres, Redis and S3/MinIO. |

Run from the repo root with `pnpm --filter @collab/ws-gateway <script>`.

## Environment

All values are parsed once at startup by `loadGatewayConfig()` in
`src/config.ts`; invalid values fail fast with a descriptive error. The repo
root `.env.example` documents the same variables for Docker Compose.

### Server

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `4001` | Integer `0`–`65535` (`0` picks an ephemeral port). |
| `HOST` | `0.0.0.0` | Bind address. |
| `NODE_ENV` | `development` | Free-form label. |
| `INSTANCE_ID` | random UUID | Must be exactly 36 characters; must be distinct per replica (Redis envelopes carry it to suppress echo). |

### Dependencies

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | — (required) | PostgreSQL connection string. |
| `REDIS_URL` | `redis://localhost:6379` | `redis://` or `rediss://`. |
| `JWT_SECRET` | — (required) | HS256 secret, at least 32 characters. |
| `JWT_ISSUER` | `collab-editor` | Expected `iss` claim. |
| `JWT_AUDIENCE` | `collab-api` | Expected `aud` claim. |
| `S3_ENDPOINT` | `http://localhost:9000` | S3-compatible endpoint (MinIO). |
| `S3_REGION` | `us-east-1` | |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | `minioadmin` / `minioadmin` | |
| `S3_BUCKET` | `collab-snapshots` | Created on startup if missing. |
| `S3_FORCE_PATH_STYLE` | `true` | Must be `true` or `false`. |

### Snapshots and connection limits

| Variable | Default | Notes |
| --- | --- | --- |
| `SNAPSHOT_UPDATE_THRESHOLD` | `1000` | Compact once this many contiguous uncompacted updates accumulate (min `1`). |
| `SNAPSHOT_IDLE_MS` | `60000` | Compact after this many ms without document activity (min `1`); an empty room is then evicted. |
| `WS_RATE_LIMIT_PER_SEC` | `100` | Per-connection token-bucket refill rate (min `1`). |
| `WS_RATE_LIMIT_BURST` | `100` | Per-connection token-bucket capacity (min `1`); defaults to the `WS_RATE_LIMIT_PER_SEC` default constant. |
| `WS_MAX_PAYLOAD_BYTES` | `1048576` | Maximum inbound WebSocket frame size (min `1`); larger frames close the socket with `1009`. |

## HTTP surface

| Route | Response |
| --- | --- |
| `GET /healthz` | `200` `{ "status": "ok", "instanceId": "<uuid>" }` — liveness, always available while the process is up. |
| `GET /readyz` | `200` `{ "status": "ready" }` once PostgreSQL and Redis answer; otherwise `503` `{ "status": "not_ready" }`. |
| `GET /metrics` | Prometheus text format from the gateway's own registry. |
| anything else | `404` `{ "error": "not_found" }`. |

WebSocket upgrades outside `/ws/{docId}` are rejected with HTTP `404` and counted in
`ws_connections_rejected_total{reason="invalid_path"}`.

## Connection lifecycle (summary)

- **Handshake** — token from the `?token=` query parameter; missing or
  invalid token closes with `4001 invalid_token`; non-UUID document id, unknown
  document or missing permission closes with `4003 forbidden`; infrastructure
  failures close with `1011 internal_error`. Rejection reasons are labelled in
  `ws_connections_rejected_total`.
- **Sync** — the gateway sends Yjs `SyncStep1` plus current awareness on join;
  editors/owners may write, viewers are read-only (their step2/update frames are
  dropped before Yjs). Every accepted update is broadcast immediately, appended
  as a gzip delta, and published to the other replicas.
- **Awareness** — relayed to peers and late joiners, answered on
  `QUERY_AWARENESS`, removed on disconnect; never persisted or applied to the
  document.
- **Framing** — `PING` is echoed byte-for-byte; malformed sync/awareness frames
  and text frames are ignored without dropping the connection. Per-connection
  rate limiting closes with `1008 rate_limit_exceeded`.
- **Restore / shutdown** — `document-restored` control events close stale-epoch
  rooms with `4010 document_restored`; idle rooms are evicted with
  `1001 room_evicted`; server shutdown closes with `1001 server_shutdown` after
  flushing pending appends.

## Tests

- `test/unit/` — pure unit tests for config, path parsing, rate limiter,
  metrics, `Room` and `RoomManager` using in-memory fakes; no services required.
- `test/integration/` — real gateway replicas in-process against real Postgres,
  Redis and MinIO. See [`test/integration/README.md`](./test/integration/README.md)
  for service setup, the `_test` database guard, migration handling and coverage.
