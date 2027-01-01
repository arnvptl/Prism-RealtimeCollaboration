/**
 * k6 WebSocket load test — 200 concurrent editors in one shared document.
 * ------------------------------------------------------------------------
 * Run against the local distributed stack (web :8080 -> NGINX -> 2 gateways):
 *
 *   k6 run loadtest/ws-collab.js
 *   # or override targets:
 *   k6 run -e API_URL=http://localhost:8080/api -e WS_URL=ws://localhost:8080/ws \
 *     loadtest/ws-collab.js
 *
 * What one VU does:
 *   1. Connects to ws://<host>/ws/{docId}?token=<jwt> (the JWT is minted in
 *      setup() for a single shared user and a single shared document, so all
 *      200 VUs collaborate on the same Y.Doc and exercise real fan-out).
 *   2. Sends a y-websocket sync step 1 frame with an empty state vector
 *      (`[0, 0, 0]` = messageSync, messageYjsSyncStep1, empty state vector).
 *      The gateway answers with its sync step 2 frame.
 *   3. Sends 9-byte application ping frames `[4, ...8-byte nonce]`. The gateway
 *      echoes the exact frame back (WS_MESSAGE.PING = 4, unicast, never
 *      persisted, never broadcast). Each VU waits 500 ms after a pong before
 *      sending the next ping, for an 8-second session.
 *
 * How latency is measured (the important part):
 *   Both metrics are measured entirely on the VU's own clock.
 *   - ws_handshake_ms: Date.now() when the socket fires `open` -> Date.now()
 *     when the first frame arrives from the gateway (the sync response).
 *   - ws_sync_rtt_ms : Date.now() just before sending a ping -> Date.now()
 *     when the gateway's echoed pong is received.
 *   We NEVER subtract a timestamp produced on the server from a timestamp
 *   produced on the load generator: separate clocks drift, so such a
 *   difference can be negative or arbitrarily inflated. A round trip
 *   (send -> receive echo) is measured on one clock and is immune to clock
 *   offset. See docs/adr/0003-websocket-benchmark-rtt.md.
 *
 * Thresholds (k6 exits non-zero when any threshold is breached):
 *   - ws_handshake_ms p(95) < 750 ms
 *   - ws_sync_rtt_ms  p(95) < 50 ms locally
 *   - ws_connect_errors rate < 0.01
 *   - ws_pongs_received count > 0 (guards against an empty RTT sample set)
 *
 * 200 VUs in the `collab` scenario == 200 concurrent WebSocket connections.
 *
 * Timers: scheduling uses k6/timers (`setTimeout` aliased as `delay`), never a
 * blocking sleep inside the message handler, so pongs and ping schedules are
 * processed on the VU event loop without stalling the iteration.
 */

import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { WebSocket } from 'k6/websockets';
import { clearTimeout, setTimeout as delay } from 'k6/timers';

const API_URL = __ENV.API_URL || 'http://localhost:8080/api';
const WS_URL = __ENV.WS_URL || 'ws://localhost:8080/ws';

/** Message type tags from packages/shared/src/ws.ts (WS_MESSAGE). */
const MESSAGE_SYNC = 0;
const MESSAGE_PING = 4;

/** How long each VU keeps its WebSocket open before closing it cleanly. */
const SESSION_MS = 8000;
/** Idle gap between receiving a pong and sending the next ping. */
const PING_INTERVAL_MS = 500;

const wsHandshakeMs = new Trend('ws_handshake_ms', true);
const wsSyncRttMs = new Trend('ws_sync_rtt_ms', true);
const wsConnectErrors = new Rate('ws_connect_errors');
const wsPongsReceived = new Counter('ws_pongs_received');
const wsConnectAttempts = new Counter('ws_connect_attempts');

export const options = {
  scenarios: {
    collab: {
      executor: 'ramping-vus',
      exec: 'collab',
      startVUs: 0,
      stages: [
        { duration: '10s', target: 200 },
        { duration: '30s', target: 200 },
        { duration: '5s', target: 0 },
      ],
      gracefulRampDown: '10s',
      tags: { scenario: 'collab' },
    },
  },
  thresholds: {
    ws_handshake_ms: ['p(95)<750'],
    ws_sync_rtt_ms: ['p(95)<50'],
    ws_connect_errors: ['rate<0.01'],
    // Guard against a silently empty RTT sample set (pings never echoed).
    ws_pongs_received: ['count>0'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

/** Parses a JSON object response body, returning null instead of throwing. */
function parseJsonBody(response) {
  try {
    const body = response.json();
    return body !== null && typeof body === 'object' ? body : null;
  } catch (err) {
    return null;
  }
}

/**
 * Runs once before the VU stages: registers one unique user, logs in with the
 * returned token and creates one shared document that every VU connects to.
 */
export function setup() {
  const unique = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const credentials = {
    email: `loadtest-${unique}@example.com`,
    password: 'loadtest-password-123',
    displayName: 'Load Test',
  };

  const registerRes = http.post(`${API_URL}/auth/register`, JSON.stringify(credentials), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'POST /api/auth/register' },
  });
  const registerBody = parseJsonBody(registerRes);
  const token =
    registerBody !== null && typeof registerBody.token === 'string' ? registerBody.token : '';
  const registered = check(registerRes, {
    'setup: register returns 201': (r) => r.status === 201,
    'setup: register returns a token': () => token.length > 0,
  });
  if (!registered || token.length === 0) {
    throw new Error(`setup: register failed (status ${registerRes.status}): ${registerRes.body}`);
  }

  const createRes = http.post(`${API_URL}/documents`, JSON.stringify({ title: 'k6 load test' }), {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    tags: { name: 'POST /api/documents' },
  });
  const createBody = parseJsonBody(createRes);
  const docId =
    createBody !== null &&
    typeof createBody.document === 'object' &&
    createBody.document !== null &&
    typeof createBody.document.id === 'string'
      ? createBody.document.id
      : '';
  const created = check(createRes, {
    'setup: create document returns 201': (r) => r.status === 201,
    'setup: create document returns an id': () => docId.length > 0,
  });
  if (!created || docId.length === 0) {
    throw new Error(
      `setup: document creation failed (status ${createRes.status}): ${createRes.body}`,
    );
  }

  return { token, docId };
}

/** Builds `[WS_MESSAGE.PING (4), ...8-byte big-endian sequence nonce]`. */
function buildPingFrame(seq) {
  const frame = new Uint8Array(9);
  frame[0] = MESSAGE_PING;
  const hi = Math.floor(seq / 0x100000000) >>> 0;
  const lo = seq >>> 0;
  frame[1] = (hi >>> 24) & 0xff;
  frame[2] = (hi >>> 16) & 0xff;
  frame[3] = (hi >>> 8) & 0xff;
  frame[4] = hi & 0xff;
  frame[5] = (lo >>> 24) & 0xff;
  frame[6] = (lo >>> 16) & 0xff;
  frame[7] = (lo >>> 8) & 0xff;
  frame[8] = lo & 0xff;
  return frame;
}

/** Returns a Uint8Array view of a binary frame, or null for text/unknown data. */
function toBinaryView(data) {
  if (typeof data === 'string' || data === null || data === undefined) return null;
  try {
    return new Uint8Array(data);
  } catch (err) {
    return null;
  }
}

/** True when `frame` starts with the ping tag and carries the same 8-byte nonce. */
function matchesNonce(frame, pingFrame) {
  if (frame.length < pingFrame.length) return false;
  for (let i = 1; i < pingFrame.length; i += 1) {
    if (frame[i] !== pingFrame[i]) return false;
  }
  return true;
}

/**
 * Scenario VU function (exec: 'collab'). Connects, performs the sync-step1
 * handshake, then exchanges ping/pong frames until the session timer closes
 * the socket.
 */
export function collab(data) {
  const { token, docId } = data;
  const url = `${WS_URL}/${docId}?token=${encodeURIComponent(token)}`;

  wsConnectAttempts.add(1);

  let closed = false;
  let intentionalClose = false;
  let handshakeSeen = false;
  let errorRecorded = false;
  let openedAt = 0;
  let pingSentAt = 0;
  let pingSeq = 0;
  let lastPingFrame = null;
  let closeTimer = null;
  let pingTimer = null;

  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';

  function clearTimers() {
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (pingTimer !== null) {
      clearTimeout(pingTimer);
      pingTimer = null;
    }
  }

  function send(frame) {
    if (closed) return false;
    try {
      socket.send(frame);
      return true;
    } catch (err) {
      return false;
    }
  }

  function recordConnectError() {
    if (errorRecorded) return;
    errorRecorded = true;
    wsConnectErrors.add(true);
  }

  function sendPing() {
    if (closed) return;
    pingSeq += 1;
    lastPingFrame = buildPingFrame(pingSeq);
    pingSentAt = Date.now();
    send(lastPingFrame);
  }

  function schedulePing(waitMs) {
    if (closed) return;
    if (pingTimer !== null) clearTimeout(pingTimer);
    pingTimer = delay(() => {
      pingTimer = null;
      sendPing();
    }, waitMs);
  }

  socket.addEventListener('open', () => {
    openedAt = Date.now();

    // y-websocket sync step 1 with an empty state vector:
    // [messageSync (0), messageYjsSyncStep1 (0), 0x00 empty state vector].
    send(new Uint8Array([MESSAGE_SYNC, 0, 0]));

    closeTimer = delay(() => {
      closeTimer = null;
      intentionalClose = true;
      closed = true;
      try {
        socket.close();
      } catch (err) {
        // The close handler still clears timers and ends the iteration.
      }
    }, SESSION_MS);
  });

  socket.addEventListener('message', (event) => {
    const frame = toBinaryView(event.data);
    if (frame === null || frame.length < 1) return;

    if (!handshakeSeen) {
      handshakeSeen = true;
      // First frame from the gateway (its sync response) closes the handshake.
      wsHandshakeMs.add(Date.now() - openedAt);
      wsConnectErrors.add(false);
      sendPing();
      return;
    }

    if (frame[0] === MESSAGE_PING) {
      // A pong is the gateway's verbatim echo of our own ping frame.
      if (lastPingFrame !== null && matchesNonce(frame, lastPingFrame)) {
        wsSyncRttMs.add(Date.now() - pingSentAt);
        wsPongsReceived.add(1);
        // One pong per ping: drop the nonce so a duplicate echo can never
        // schedule a second ping chain.
        lastPingFrame = null;
        schedulePing(PING_INTERVAL_MS);
      }
      return;
    }

    // Sync (0), awareness (1) and any other frame types are irrelevant here.
  });

  socket.addEventListener('error', () => {
    recordConnectError();
  });

  socket.addEventListener('close', () => {
    // A socket that closes before the first frame (rejected JWT, refused
    // upgrade, dropped connection) is a failed connection unless we initiated
    // the close ourselves.
    if (!handshakeSeen && !intentionalClose) {
      recordConnectError();
    }
    closed = true;
    clearTimers();
  });
}
