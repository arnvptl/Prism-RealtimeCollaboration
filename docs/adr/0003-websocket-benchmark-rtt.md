# ADR 0003: WebSocket Benchmark Latency Is Measured as Single-Clock Round Trip

- **Status:** Accepted
- **Date:** 2027-01-01
- **Deciders:** Platform / performance team
- **Related:** ADR 0001, ADR 0002, `loadtest/ws-collab.js`

## Context

The project has two testable performance goals: 200 concurrent WebSocket connections through the stack, and, with two gateway replicas behind NGINX, "Client A on Server 1 and Client B on Server 2 must sync in <50 ms locally". The load test (`loadtest/ws-collab.js`) must produce latency numbers that survive review: `ws_handshake_ms` p(95) < 750 ms, `ws_sync_rtt_ms` p(95) < 50 ms locally, and `ws_connect_errors` rate < 0.01.

The tempting shortcut is to stamp each frame on both sides and subtract: client records `t1` before sending, server records `t2` on receipt and `t3` before replying, client records `t4` on receipt, then reports `t2 - t1` (upload), `t4 - t3` (download), or `t4 - t3 + t2 - t1`. That is unsound whenever the two processes do not share a clock, which is the normal case: k6 runs in its own container, gateways run in `ws-gateway-1` / `ws-gateway-2` containers, and in production they sit on different hosts.

## Decision

All client-observed WebSocket latency metrics are **round-trip times measured on the VU's own clock**: send a frame, receive a correlated frame, subtract two timestamps read in the same process. No metric subtracts a server timestamp from a client timestamp.

### Why cross-clock subtraction fails

Let the client clock show true time `t` and the server clock show `t + θ`, where `θ` is an arbitrary offset (milliseconds to minutes). θ changes with NTP steps, VM suspend/resume, manual clock changes and fleet drift between the two gateway containers.

A ping sent at true time `t1` reaches the server at `t2 = t1 + d_up`; the server stamps `S2 = t2 + θ`. The server echoes at `t3 = t2 + p` (`p` = server processing) and stamps `S3 = t3 + θ`. The client receives it at `t4 = t3 + d_down` on its own clock.

- Single-clock RTT: `t4 - t1 = d_up + p + d_down`. The offset does not appear at all.
- Cross-clock "upload": `S2 - t1 = d_up + θ` — wrong by θ.
- Cross-clock "download": `t4 - S3 = d_down - θ` — wrong by −θ, and **negative** whenever the server clock is ahead by more than the network delay.
- Cross-clock "RTT": `(S2 - t1) + (S3 - S2) + (t4 - S3) = t4 - t1` — θ cancels in the total, but only if no clock steps between the stamps; each individual term is still uninterpretable, and the formula is easy to break in review. A direct echo on one clock makes the mistake impossible.

The same reasoning applies across replicas: `ws-gateway-1` and `ws-gateway-2` may disagree by tens of milliseconds, so one gateway cannot stamp the other's frames and subtract.

### What `loadtest/ws-collab.js` measures

**`ws_handshake_ms`** — `Date.now()` when the VU's socket fires `open`, minus `Date.now()` when the first binary frame arrives from the gateway. The VU sends a y-websocket sync step 1 (`new Uint8Array([0, 0, 0])`) on open; the first frame back is the gateway's sync response, which cannot be produced until the room has been loaded from the latest S3 snapshot plus PostgreSQL deltas. Because `open` fires after the HTTP upgrade completes, this metric excludes TCP/TLS/upgrade time (k6's built-in `ws_connecting` covers that) and isolates "gateway accepted the upgraded socket and completed the first sync exchange". Under the 200-VU ramp the first VUs into a cold room pay room-load cost, which is why the p(95) budget is 750 ms.

**`ws_sync_rtt_ms`** — the VU sends a 9-byte application ping `[4, ...8-byte nonce]` (`WS_MESSAGE.PING = 4` in `packages/shared/src/ws.ts`), records `pingSentAt = Date.now()`, and waits for the gateway's echo. If the first byte of an incoming frame is `4` and the 8 nonce bytes match the last ping sent by this VU, it records `Date.now() - pingSentAt`; the nonce prevents a stale reply from being attributed to a newer ping. After each pong the VU waits 500 ms (scheduled with `setTimeout` from `k6/timers`, never a blocking sleep inside the message handler) before the next ping, for an 8-second session per VU. Sync (0) and awareness (1) frames are ignored for timing.

The gateway handles `PING` as a **unicast echo**: the exact frame goes back to the sender only. It is not broadcast on `doc:{docId}`, not appended to `document_updates`, not stored in `Y.Doc`, and not counted as an edit. It shares the connection's 100 msg/s rate limit, which the 2 pings/second loop stays far below. The resulting RTT is the full path `k6 -> NGINX (:8080) -> gateway (:4001) -> NGINX -> k6`, dominated on localhost by two proxy hops and event-loop scheduling. It measures gateway echo latency, not broadcast fan-out to the other 199 sockets.

**`ws_connect_errors`** — Rate metric. A connection adds `false` when the handshake frame arrives and `true` if the socket errors, or closes before the handshake unless the VU itself closed it at session end. `ws_connect_attempts` and `ws_pongs_received` are counters for context.

### Scenario and thresholds

One `collab` ramping-VUs scenario: 0 -> 200 VUs over 10 s, hold 200 for 30 s, ramp to 0 over 5 s, `gracefulRampDown: 10s`. `setup()` registers one unique user and creates one shared document, so all 200 sockets join the same room and exercise real same-document fan-out and persistence rather than 200 isolated rooms. Thresholds: `ws_handshake_ms: p(95) < 750`, `ws_sync_rtt_ms: p(95) < 50`, `ws_connect_errors: rate < 0.01`. k6 exits non-zero if a threshold is breached.

Run locally with `k6 run loadtest/ws-collab.js`, or via Docker against the compose stack (the `loadtest` job in `.github/workflows/ci.yml` runs exactly this on `workflow_dispatch`):

```bash
docker run --rm --add-host=host.docker.internal:host-gateway \
  -e API_URL=http://host.docker.internal:8080/api \
  -e WS_URL=ws://host.docker.internal:8080/ws \
  -i grafana/k6 run - < loadtest/ws-collab.js
```

### Cross-replica <50 ms sync is validated separately

The `ws_sync_rtt_ms` ping measures edge + gateway echo; it does not prove that an edit on replica 1 reaches a socket on replica 2 within 50 ms. That claim comes from the integration/e2e tests, which run both clients (or both WebSocket connections) in **one test process on one host clock**: connection A (pinned to `ws-gateway-1`) sends an update, connection B (pinned to `ws-gateway-2`) receives it via Redis Pub/Sub, and the test takes `Date.now()` before sending and after receiving. Both timestamps come from the same process clock, so the difference is again an offset-free round trip that includes both gateway hops, Redis fan-out and any persistence wait. When replicas and clients live on different hosts, a one-clock measurement is impossible from outside; the right tools are RTT-style probes, or distributed tracing with explicit clock-skew bounds. The performance target is explicitly "locally" (single Docker host), where the single-clock test is valid.

### Server-side Prometheus metric semantics

Gateways export `sync_broadcast_latency_ms` (alongside `websocket_active_connections` and `yjs_update_size_bytes`) on `GET :4001/metrics` (`apps/ws-gateway/src/metrics.ts`). It measures, on the receiving gateway's own clock, the time from taking an update off the local socket or Redis listener to dispatching it to all local subscribers — for a local edit, after its Postgres seq round-trip and the initiation of the Redis publish; for a remote Pub/Sub update, from message receipt to local fan-out. Both timestamps come from one process, so it is immune to cross-host clock offsets, but it also **cannot** represent client-perceived latency: it excludes client network time, the NGINX hops, and delivery to remote replicas and their clients. It is an operational signal for event-loop stalls, slow persistence/Redis publishes and oversized updates, and must never be compared directly with `ws_sync_rtt_ms`.

## Consequences

- Reported client latencies cannot be driven negative or inflated by offsets between client, gateway and replica clocks, NTP steps between hosts, container suspend or gateway fleet skew; both readings of each sample come from the same VU process.
- `ws_sync_rtt_ms` includes two NGINX hops and gateway echo work; `p(95) < 50 ms` is a local Docker-host target, not a WAN promise. GitHub-hosted runners are noisier, so the CI load-test job is a regression signal rather than a hard SLA gate.
- The sample is only as good as `Date.now()` resolution (1 ms) and VU timer scheduling; a 500 ms ping cadence yields roughly 16 samples per 8 s session per VU, plenty for p95 across 200 VUs. k6 exposes no monotonic clock to JS, so a large wall-clock step inside the load-generator host during a run could still distort that run's samples; normal NTP slewing does not.
- Server-timestamp metrics were rejected not because cross-clock subtraction can never be summed correctly, but because the echo method is simpler to review and cannot be misused.

## Alternatives considered

- **Client and server timestamp subtraction.** Rejected: produces negative or inflated latencies and depends on clock synchronisation we do not control.
- **NTP/PTP-synchronised clocks and one-way delay estimates.** Overkill for a benchmark, still leaves residual skew, and needs privileges on hosts and CI runners.
- **Server-side timing only.** Cheap, but omits NGINX and client network; would report ~0 ms and hide real user-visible latency.
- **Using Yjs sync updates as timing probes.** Doc-state dependent, coalesced with other traffic, and hard to correlate; a nonce-tagged `PING(4)` echo gives an unambiguous correlation.

## Interview defence note

If an interviewer asks "your client and server clocks differ, so how is your latency not negative?" or "why not just send timestamps?", the answer is: we never compare timestamps from two clocks. The gateway echoes the client's ping frame verbatim, and the client subtracts two of its own `Date.now()` readings, so any clock offset cancels before the number exists (offset-free RTT, not one-way delay). Cross-replica sync is validated in a single test process on one clock, and the server-side `sync_broadcast_latency_ms` metric is explicitly local receipt-to-fan-out, not a cross-host latency.
