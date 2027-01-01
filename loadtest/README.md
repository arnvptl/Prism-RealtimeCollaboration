# WebSocket Load Test (k6)

`ws-collab.js` drives **200 concurrent WebSocket connections** (ramping VUs) into
one shared document through the NGINX edge, the two stateless gateway replicas
and Redis Pub/Sub.

## Prerequisites

- Local stack running: `docker compose up -d --build`
- k6 installed (`k6 run loadtest/ws-collab.js`), or run k6 from Docker:

```bash
docker run --rm --add-host=host.docker.internal:host-gateway \
  -e API_URL=http://host.docker.internal:8080/api \
  -e WS_URL=ws://host.docker.internal:8080/ws \
  -i grafana/k6 run - < loadtest/ws-collab.js
```

On Linux hosts, `localhost:8080` also works instead of `host.docker.internal`.

## What it measures

| Metric              | Meaning                                                            | Threshold     |
| ------------------- | ------------------------------------------------------------------ | ------------- |
| `ws_handshake_ms`   | socket `open` -> first frame received (sync step 1 -> step 2)      | `p(95) < 750` |
| `ws_sync_rtt_ms`    | ping send -> echoed pong received, measured on the VU's own clock  | `p(95) < 50`  |
| `ws_connect_errors` | rate of connections that errored or closed before the handshake    | `rate < 0.01` |
| `ws_pongs_received` | number of echoed pongs (guards against an empty RTT sample set)    | `count > 0`   |

Both latency metrics are single-clock round trips: the VU sends
`[4, ...8-byte nonce]` and the gateway echoes the identical frame back as
`WS_MESSAGE.PING` (4). No client/server timestamp subtraction is involved, so
clock skew cannot corrupt the numbers. See `docs/adr/0003-websocket-benchmark-rtt.md`.

`setup()` registers one unique user and creates one document; every VU joins
that same document, so the run exercises real same-room fan-out rather than
200 isolated rooms.

## Environment overrides

- `API_URL` (default `http://localhost:8080/api`)
- `WS_URL` (default `ws://localhost:8080/ws`)
