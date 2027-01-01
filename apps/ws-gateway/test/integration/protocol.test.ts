/**
 * In-process integration tests for the WebSocket gateway protocol surface:
 * authentication (4001), authorization (4003), Yjs sync, read-only viewers,
 * awareness relay, PING echo, malformed frame tolerance, rate limiting (1008),
 * HTTP endpoints (/healthz, /readyz, /metrics) and upgrade path validation.
 *
 * Needs Postgres (`*_test` database), Redis and MinIO/S3 (see ./README.md).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { WS_MESSAGE } from '@collab/shared';
import {
  TestClient,
  TEXT_KEY,
  createDocument,
  createUser,
  documentWsUrl,
  frameEquals,
  getDocumentCounters,
  grantRole,
  listDocumentUpdates,
  queryAwarenessFrame,
  setupHarness,
  signTestToken,
  startGateway,
  waitFor,
  withTimeout,
  type Harness,
  type RunningGateway,
  type SeededDocument,
  type SeededUser,
} from './helpers';

let harness: Harness;
let gateways: RunningGateway[] = [];
let clients: TestClient[] = [];

beforeAll(async () => {
  harness = await setupHarness();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  await harness.reset();
});

afterEach(async () => {
  const openClients = clients;
  clients = [];
  await Promise.all(openClients.map((client) => client.dispose()));

  const running = gateways;
  gateways = [];
  await Promise.all(running.map((gateway) => gateway.gateway.stop()));
});

async function launchGateway(
  overrides: Record<string, string | undefined> = {},
): Promise<RunningGateway> {
  const gateway = await startGateway(harness, overrides);
  gateways.push(gateway);
  return gateway;
}

async function connect(url: string): Promise<TestClient> {
  const client = new TestClient(url);
  clients.push(client);
  await withTimeout(client.opened, 5_000, 'WebSocket client to open');
  return client;
}

interface SeededCollaborators {
  owner: SeededUser;
  editor: SeededUser;
  viewer: SeededUser;
  outsider: SeededUser;
  doc: SeededDocument;
}

async function seedDocument(): Promise<SeededCollaborators> {
  const owner = await createUser(harness, { displayName: 'Owner' });
  const editor = await createUser(harness, { displayName: 'Editor' });
  const viewer = await createUser(harness, { displayName: 'Viewer' });
  const outsider = await createUser(harness, { displayName: 'Outsider' });
  const doc = await createDocument(harness, owner.id);
  await grantRole(harness, {
    docId: doc.id,
    userId: editor.id,
    role: 'editor',
    grantedBy: owner.id,
  });
  await grantRole(harness, {
    docId: doc.id,
    userId: viewer.id,
    role: 'viewer',
    grantedBy: owner.id,
  });
  return { owner, editor, viewer, outsider, doc };
}

function pingPayload(text: string): Uint8Array {
  const bytes = Buffer.from(text, 'utf8');
  const frame = new Uint8Array(1 + bytes.length);
  frame[0] = WS_MESSAGE.PING;
  frame.set(bytes, 1);
  return frame;
}

async function fetchMetrics(gateway: RunningGateway): Promise<string> {
  const response = await fetch(`${gateway.httpBaseUrl}/metrics`);
  expect(response.status).toBe(200);
  return response.text();
}

describe('authentication and authorization', () => {
  it('closes connections with 4001 invalid_token for missing, malformed, expired, or wrongly-signed tokens', async () => {
    const { owner, doc } = await seedDocument();
    const gateway = await launchGateway();
    const now = Math.floor(Date.now() / 1000);

    const invalidUrls: { label: string; url: string }[] = [
      { label: 'missing token', url: documentWsUrl(gateway, doc.id, null) },
      { label: 'malformed token', url: documentWsUrl(gateway, doc.id, 'not-a-jwt') },
      {
        label: 'token signed with another secret',
        url: documentWsUrl(
          gateway,
          doc.id,
          await signTestToken(owner.id, {
            secret: 'a-completely-different-secret-0123456789abcdef',
          }),
        ),
      },
      {
        label: 'wrong issuer',
        url: documentWsUrl(
          gateway,
          doc.id,
          await signTestToken(owner.id, { issuer: 'some-other-issuer' }),
        ),
      },
      {
        label: 'wrong audience',
        url: documentWsUrl(
          gateway,
          doc.id,
          await signTestToken(owner.id, { audience: 'some-other-audience' }),
        ),
      },
      {
        label: 'expired token',
        url: documentWsUrl(
          gateway,
          doc.id,
          await signTestToken(owner.id, { expiresAt: now - 60 }),
        ),
      },
      {
        label: 'non-UUID subject',
        url: documentWsUrl(
          gateway,
          doc.id,
          await signTestToken(owner.id, { subject: 'not-a-uuid' }),
        ),
      },
    ];

    for (const testCase of invalidUrls) {
      const client = new TestClient(testCase.url);
      clients.push(client);
      const info = await withTimeout(client.closed, 5_000, `close for ${testCase.label}`);
      expect(info, testCase.label).toEqual({ code: 4001, reason: 'invalid_token' });
    }

    // Each rejection is counted exactly once with its Prometheus reason label.
    const metrics = await fetchMetrics(gateway);
    expect(metrics).toContain('ws_connections_rejected_total{reason="invalid_token"} 7');
  });

  it('closes authenticated non-members and invalid document ids with 4003 forbidden', async () => {
    const { owner, outsider, doc } = await seedDocument();
    const gateway = await launchGateway();

    const ownerToken = await signTestToken(owner.id);
    const forbiddenUrls: { label: string; url: string }[] = [
      {
        label: 'authenticated user without a permission row',
        url: documentWsUrl(gateway, doc.id, await signTestToken(outsider.id)),
      },
      {
        label: 'token for a user id that does not exist',
        url: documentWsUrl(gateway, doc.id, await signTestToken(randomUUID())),
      },
      {
        label: 'document UUID that does not exist',
        url: documentWsUrl(gateway, randomUUID(), ownerToken),
      },
      { label: 'non-UUID document id', url: documentWsUrl(gateway, 'not-a-uuid', ownerToken) },
    ];

    for (const testCase of forbiddenUrls) {
      const client = new TestClient(testCase.url);
      clients.push(client);
      const info = await withTimeout(client.closed, 5_000, `close for ${testCase.label}`);
      expect(info, testCase.label).toEqual({ code: 4003, reason: 'forbidden' });
    }

    const metrics = await fetchMetrics(gateway);
    expect(metrics).toContain('ws_connections_rejected_total{reason="forbidden"} 4');
  });
});

describe('document synchronization', () => {
  it('syncs edits between owner and editor, lets viewers read, and drops viewer writes', async () => {
    const { owner, editor, viewer, doc } = await seedDocument();
    const gateway = await launchGateway();

    const alice = await connect(documentWsUrl(gateway, doc.id, await signTestToken(owner.id)));
    const bob = await connect(documentWsUrl(gateway, doc.id, await signTestToken(editor.id)));

    alice.edit((ydoc) => {
      ydoc.getText(TEXT_KEY).insert(0, 'Hello');
    });
    await bob.waitForText('Hello');
    expect(alice.getText()).toBe('Hello');

    bob.edit((ydoc) => {
      ydoc.getText(TEXT_KEY).insert(5, ' collaborative world');
    });
    await alice.waitForText('Hello collaborative world');
    expect(bob.getText()).toBe('Hello collaborative world');

    // Both edits were durably appended in seq order with epoch 0.
    const counters = await waitFor(async () => {
      const value = await getDocumentCounters(harness, doc.id);
      return value.updateSeq === 2 ? value : null;
    }, 'two persisted document updates');
    expect(counters).toEqual({ epoch: 0, updateSeq: 2, compactedSeq: 0 });
    const updates = await listDocumentUpdates(harness, doc.id);
    expect(updates.map((update) => Number(update.seq))).toEqual([1, 2]);
    expect(updates.every((update) => update.epoch === 0)).toBe(true);

    // A viewer connecting late receives the full current state through sync.
    const carol = await connect(documentWsUrl(gateway, doc.id, await signTestToken(viewer.id)));
    await carol.waitForText('Hello collaborative world');

    // Viewer edits are dropped before Yjs sees them.
    carol.edit((ydoc) => {
      ydoc.getText(TEXT_KEY).insert(0, 'HACK ');
    });
    // The viewer's own local replica has the edit...
    expect(carol.getText()).toBe('HACK Hello collaborative world');

    // ...but the server processes frames in order: once the PING sent after
    // the edit has been echoed, the write frame has definitely been dropped.
    const marker = pingPayload('viewer-write-dropped');
    carol.sendRaw(marker);
    await carol.waitForFrame((frame) => frameEquals(frame, marker), 'pong for viewer marker');

    // A freshly connected client only sees the gateway's state.
    const dave = await connect(documentWsUrl(gateway, doc.id, await signTestToken(viewer.id)));
    await dave.waitForText('Hello collaborative world');

    expect(alice.getText()).toBe('Hello collaborative world');
    expect(bob.getText()).toBe('Hello collaborative world');
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 2,
      compactedSeq: 0,
    });
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(2);
  });
});

describe('awareness', () => {
  async function waitForAwarenessName(
    client: TestClient,
    clientID: number,
    name: string,
  ): Promise<void> {
    await waitFor(
      () => {
        const state = client.awareness.getStates().get(clientID);
        return state?.user?.name === name ? state : null;
      },
      `client ${clientID} to observe presence name ${JSON.stringify(name)}`,
    );
  }

  async function waitForAwarenessRemoval(client: TestClient, clientID: number): Promise<void> {
    await waitFor(
      () => (client.awareness.getStates().has(clientID) ? null : true),
      `client ${clientID} to disappear from presence`,
    );
  }

  it('relays presence, answers QueryAwareness, never persists awareness, and clears it on disconnect', async () => {
    const { owner, editor, viewer, doc } = await seedDocument();
    const gateway = await launchGateway();

    const alice = await connect(documentWsUrl(gateway, doc.id, await signTestToken(owner.id)));
    const bob = await connect(documentWsUrl(gateway, doc.id, await signTestToken(editor.id)));

    alice.awareness.setLocalStateField('user', { name: 'Alice', color: '#e11d48' });
    await waitForAwarenessName(bob, alice.awareness.clientID, 'Alice');

    bob.awareness.setLocalStateField('user', { name: 'Bob', color: '#2563eb' });
    await waitForAwarenessName(alice, bob.awareness.clientID, 'Bob');

    // Late joiners receive the existing presence states with the join.
    const carol = await connect(documentWsUrl(gateway, doc.id, await signTestToken(viewer.id)));
    await waitForAwarenessName(carol, alice.awareness.clientID, 'Alice');
    await waitForAwarenessName(carol, bob.awareness.clientID, 'Bob');

    // Explicit QueryAwareness elicits a fresh awareness frame from the server.
    const framesBeforeQuery = carol.frames.length;
    carol.sendRaw(queryAwarenessFrame());
    await waitFor(
      () =>
        carol.frames
          .slice(framesBeforeQuery)
          .some((frame) => frame[0] === WS_MESSAGE.AWARENESS)
          ? true
          : null,
      'awareness frame in reply to QueryAwareness',
    );

    // Awareness lives only in the Awareness protocol: nothing reached the doc
    // or the durable update log.
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(0);
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 0,
      compactedSeq: 0,
    });
    expect(alice.getText()).toBe('');
    expect(bob.getText()).toBe('');

    // Disconnecting removes the states that connection controlled.
    await alice.dispose();
    await waitForAwarenessRemoval(bob, alice.awareness.clientID);
    await waitForAwarenessRemoval(carol, alice.awareness.clientID);
    // Bob's presence is unaffected.
    expect(carol.awareness.getStates().get(bob.awareness.clientID)?.user?.name).toBe('Bob');

    // Still nothing durable.
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(0);
    expect((await getDocumentCounters(harness, doc.id)).updateSeq).toBe(0);
  });
});

describe('framing, malformed input, and rate limiting', () => {
  it('echoes PING frames byte-for-byte and survives malformed and non-binary frames', async () => {
    const { owner, doc } = await seedDocument();
    const gateway = await launchGateway();
    const alice = await connect(documentWsUrl(gateway, doc.id, await signTestToken(owner.id)));

    // PING with a UTF-8 nonce and PING with arbitrary binary bytes are echoed verbatim.
    const textPing = pingPayload('nonce-42');
    alice.sendRaw(textPing);
    await alice.waitForFrame((frame) => frameEquals(frame, textPing), 'text ping echo');

    const binaryPing = Uint8Array.from([WS_MESSAGE.PING, 0x00, 0xff, 0x7f, 0x80, 0x01]);
    alice.sendRaw(binaryPing);
    await alice.waitForFrame((frame) => frameEquals(frame, binaryPing), 'binary ping echo');

    // A text frame is ignored (the protocol is binary only).
    alice.sendRaw('this is not a binary protocol frame');

    const malformedFrames: Uint8Array[] = [
      // Empty frame.
      new Uint8Array(0),
      // SYNC with no sync subtype.
      Uint8Array.from([WS_MESSAGE.SYNC]),
      // SyncStep1 with a truncated/missing state vector.
      Uint8Array.from([WS_MESSAGE.SYNC, 0]),
      // AWARENESS claiming a length with no payload bytes.
      Uint8Array.from([WS_MESSAGE.AWARENESS, 5]),
      // SyncStep2 whose payload is too short for the declared byte length.
      Uint8Array.from([WS_MESSAGE.SYNC, 1, 3, 1, 2]),
      // Unknown message type.
      Uint8Array.from([99, 1, 2, 3]),
      // QUERY_AWARENESS followed by trailing junk bytes is tolerated.
      Uint8Array.from([WS_MESSAGE.QUERY_AWARENESS, 0xff, 0xff]),
    ];
    for (const frame of malformedFrames) {
      alice.sendRaw(frame);
    }

    // The connection is still healthy: a final ping is echoed and edits flow.
    const finalPing = pingPayload('still-alive');
    alice.sendRaw(finalPing);
    await alice.waitForFrame((frame) => frameEquals(frame, finalPing), 'final ping echo');
    expect(alice.frames.filter((frame) => frameEquals(frame, finalPing))).toHaveLength(1);

    alice.edit((ydoc) => {
      ydoc.getText(TEXT_KEY).insert(0, 'still alive');
    });
    const bob = await connect(documentWsUrl(gateway, doc.id, await signTestToken(owner.id)));
    await bob.waitForText('still alive');

    const metrics = await fetchMetrics(gateway);
    expect(metrics).toContain('ws_messages_total{type="non_binary"} 1');
    expect(metrics).toContain('ws_messages_total{type="ping"} 3');
    expect(metrics).toContain('ws_messages_total{type="unknown"} 1');
  });

  it('closes a connection with 1008 rate_limit_exceeded once its token bucket is empty', async () => {
    const { owner, doc } = await seedDocument();
    const gateway = await launchGateway({ WS_RATE_LIMIT_BURST: '4', WS_RATE_LIMIT_PER_SEC: '1' });
    const alice = new TestClient(documentWsUrl(gateway, doc.id, await signTestToken(owner.id)));
    clients.push(alice);
    await withTimeout(alice.opened, 5_000, 'client open');

    // The automatic handshake frames (SyncStep1, QueryAwareness and the
    // SyncStep2 reply) and then pings all consume tokens from the same bucket.
    // Twelve pings sent in one burst outlast a burst of 4 even if a refill
    // happens meanwhile.
    const ping = pingPayload('spam');
    for (let i = 0; i < 12; i += 1) {
      try {
        alice.sendRaw(ping);
      } catch {
        break;
      }
    }

    const info = await withTimeout(alice.closed, 5_000, 'rate limit close');
    expect(info).toEqual({ code: 1008, reason: 'rate_limit_exceeded' });

    const metrics = await fetchMetrics(gateway);
    expect(metrics).toContain('ws_connections_rejected_total{reason="rate_limited"} 1');
  });
});

describe('HTTP endpoints', () => {
  it('serves health, readiness, metrics, and rejects unknown paths and upgrades', async () => {
    const gateway = await launchGateway();

    const health = await fetch(`${gateway.httpBaseUrl}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: 'ok',
      instanceId: gateway.config.instanceId,
    });

    const ready = await fetch(`${gateway.httpBaseUrl}/readyz`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ready' });

    const initialMetrics = await fetch(`${gateway.httpBaseUrl}/metrics`);
    expect(initialMetrics.status).toBe(200);
    expect(initialMetrics.headers.get('content-type') ?? '').toContain('text/plain');
    const initialText = await initialMetrics.text();
    expect(initialText).toContain('# TYPE websocket_active_connections gauge');
    expect(initialText).toContain('# TYPE yjs_update_size_bytes histogram');
    expect(initialText).toContain('# TYPE sync_broadcast_latency_ms histogram');
    expect(initialText).toMatch(/^websocket_active_connections 0$/m);

    const missing = await fetch(`${gateway.httpBaseUrl}/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });

    // Any upgrade path other than /ws/{docId} is rejected with HTTP 404.
    const rejectedStatus = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`${gateway.wsBaseUrl}/not-the-ws-path`);
      socket.on('unexpected-response', (request, response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        request.destroy();
        resolve(status);
      });
      socket.on('open', () => {
        socket.terminate();
        reject(new Error('Expected the upgrade to be rejected'));
      });
      socket.on('error', () => {
        // Expected when the handshake is rejected.
      });
    });
    expect(rejectedStatus).toBe(404);

    const afterRejection = await fetchMetrics(gateway);
    expect(afterRejection).toContain('ws_connections_rejected_total{reason="invalid_path"} 1');
  });

  it('tracks active connections in the websocket_active_connections gauge', async () => {
    const { owner, doc } = await seedDocument();
    const gateway = await launchGateway();

    const alice = await connect(documentWsUrl(gateway, doc.id, await signTestToken(owner.id)));
    await waitFor(
      async () => (/^websocket_active_connections 1$/m.test(await fetchMetrics(gateway)) ? true : null),
      'active connections gauge to reach 1',
    );

    await alice.dispose();
    await waitFor(
      async () => (/^websocket_active_connections 0$/m.test(await fetchMetrics(gateway)) ? true : null),
      'active connections gauge to return to 0',
    );
  });
});
