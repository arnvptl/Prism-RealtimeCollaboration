import { afterEach, describe, expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import type { Pool } from 'pg';
import { APPEND_DELTA_SQL, type SnapshotStore } from '@collab/backend-core';
import { WS_CLOSE, WS_CLOSE_REASON, WS_MESSAGE, type Role } from '@collab/shared';
import { createMetrics, type GatewayMetrics } from '../../src/metrics';
import type { PersistenceLogger } from '../../src/persistence';
import { TokenBucket } from '../../src/rate-limit';
import { REMOTE_ORIGIN, Room, type RoomHost } from '../../src/room';
import {
  FakeSocket,
  TEXT_KEY,
  awarenessFrame,
  buildUpdate,
  pingFrame,
  queryAwarenessFrame,
  syncStep1Frame,
  syncStep2Frame,
  syncUpdateFrame,
} from './fakes';

const DOC_ID = '11111111-1111-4111-8111-111111111111';

function first<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('expected at least one item');
  return item;
}

interface FakeHostState {
  host: RoomHost;
  metrics: GatewayMetrics;
  appendQueries: { sql: string; params: unknown[] }[];
  published: { docId: string; seq: number; update: Uint8Array }[];
  awarenessPublished: { docId: string; payload: Uint8Array }[];
  logger: {
    infos: string[];
    warns: { message: string; error: unknown }[];
    errors: { message: string; error: unknown }[];
  };
  events: string[];
}

function createFakeHost(options: { threshold?: number; idleMs?: number } = {}): FakeHostState {
  const metrics = createMetrics();
  const appendQueries: FakeHostState['appendQueries'] = [];
  const published: FakeHostState['published'] = [];
  const awarenessPublished: FakeHostState['awarenessPublished'] = [];
  const logger: FakeHostState['logger'] = { infos: [], warns: [], errors: [] };
  const events: string[] = [];
  let nextSeq = 1;

  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      appendQueries.push({ sql, params: params ?? [] });
      if (sql === APPEND_DELTA_SQL) {
        const seq = nextSeq;
        nextSeq += 1;
        return { rows: [{ seq: String(seq) }] };
      }
      throw new Error(`Unexpected SQL in fake pool: ${sql}`);
    },
  } as unknown as Pool;

  const snapshotStore: SnapshotStore = {
    ensureBucket: async () => undefined,
    put: async () => undefined,
    get: async () => {
      throw new Error('snapshot get is not expected in room unit tests');
    },
    delete: async () => undefined,
  };

  const persistenceLogger: PersistenceLogger = {
    info: (message) => {
      logger.infos.push(message);
    },
    warn: (message, error) => {
      logger.warns.push({ message, error });
    },
    error: (message, error) => {
      logger.errors.push({ message, error });
    },
  };

  const host: RoomHost = {
    pool,
    snapshotStore,
    metrics,
    logger: persistenceLogger,
    snapshotUpdateThreshold: options.threshold ?? 1000,
    snapshotIdleMs: options.idleMs ?? 60_000,
    publishDocUpdate: async (docId, seq, update) => {
      published.push({ docId, seq, update: Uint8Array.from(update) });
    },
    publishAwareness: (docId, awarenessUpdate) => {
      awarenessPublished.push({ docId, payload: Uint8Array.from(awarenessUpdate) });
    },
    onRoomIdle: () => {
      events.push('idle');
    },
    onRoomStale: () => {
      events.push('stale');
    },
    onRoomFailure: () => {
      events.push('failure');
    },
  };

  return { host, metrics, appendQueries, published, awarenessPublished, logger, events };
}

const rooms: Room[] = [];
const resources: { destroy(): void }[] = [];

afterEach(async () => {
  for (const room of rooms.splice(0)) {
    await room.destroy(WS_CLOSE.GOING_AWAY, 'test_teardown');
  }
  for (const resource of resources.splice(0)) {
    resource.destroy();
  }
});

function createRoom(options: { seedText?: string; threshold?: number; idleMs?: number } = {}) {
  const doc = new Y.Doc();
  // Seeding happens before the Room attaches its listeners, so it creates no
  // updates, no appends and no publishes.
  if (options.seedText) doc.getText(TEXT_KEY).insert(0, options.seedText);
  const state = createFakeHost(options);
  const room = new Room({
    docId: DOC_ID,
    epoch: 0,
    doc,
    host: state.host,
    initialCompactedSeq: 0,
    initialContiguousSeq: 0,
  });
  rooms.push(room);
  return { room, host: state, doc };
}

interface JoinOptions {
  canWrite?: boolean;
  role?: Role;
  capacity?: number;
  refillPerSec?: number;
  pendingMessages?: Buffer[];
  ready?: boolean;
}

function join(room: Room, options: JoinOptions = {}) {
  const sock = new FakeSocket();
  const role: Role = options.role ?? (options.canWrite === false ? 'viewer' : 'editor');
  const canWrite = options.canWrite ?? role !== 'viewer';
  const bucket = new TokenBucket(options.capacity ?? 10_000, options.refillPerSec ?? 1_000);
  room.join(sock.asWebSocket(), {
    userId: 'user-1',
    role,
    canWrite,
    bucket,
    pendingMessages: options.pendingMessages,
  });
  if (options.ready !== false) room.setReady(sock.asWebSocket());
  return { sock, ws: sock.asWebSocket(), bucket };
}

function readFrame(frame: Uint8Array): { messageType: number; decoder: decoding.Decoder } {
  const decoder = decoding.createDecoder(frame);
  return { messageType: decoding.readVarUint(decoder), decoder };
}

/** Apply a SYNC frame sent by the server to a mirror document. */
function applySyncFrame(
  frame: Uint8Array,
  doc: Y.Doc,
): { messageType: number; syncType: number | null } {
  const { messageType, decoder } = readFrame(frame);
  if (messageType !== WS_MESSAGE.SYNC) return { messageType, syncType: null };
  const out = encoding.createEncoder();
  encoding.writeVarUint(out, WS_MESSAGE.SYNC);
  const syncType = syncProtocol.readSyncMessage(decoder, out, doc, 'mirror');
  return { messageType, syncType };
}

function awarenessUpdateFrom(payload: Uint8Array, clientId: number): { [x: string]: any } | undefined {
  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);
  try {
    awarenessProtocol.applyAwarenessUpdate(awareness, payload, 'test');
    return awareness.getStates().get(clientId);
  } finally {
    awareness.destroy();
    doc.destroy();
  }
}

describe('Room membership and sync protocol', () => {
  it('sends a SyncStep1 frame on join and tracks the active connection', () => {
    const { room, host } = createRoom({ seedText: 'hello' });
    const { sock } = join(room);

    expect(room.connectionCount).toBe(1);
    expect(host.metrics.activeConnections()).toBe(1);

    const frames = sock.drain();
    expect(frames).toHaveLength(1);
    const { messageType, decoder } = readFrame(first(frames));
    expect(messageType).toBe(WS_MESSAGE.SYNC);
    expect(decoding.readVarUint(decoder)).toBe(syncProtocol.messageYjsSyncStep1);
    expect(Array.from(decoding.readVarUint8Array(decoder))).toEqual(
      Array.from(Y.encodeStateVector(room.doc)),
    );
  });

  it('answers SyncStep1 with SyncStep2 containing the server state, only to the requester', () => {
    const { room } = createRoom({ seedText: 'hello' });
    const requester = join(room, { canWrite: false, role: 'viewer' });
    const bystander = join(room);
    requester.sock.drain();
    bystander.sock.drain();

    const clientDoc = new Y.Doc();
    resources.push(clientDoc);
    room.handleMessage(requester.ws, Buffer.from(syncStep1Frame(clientDoc)));

    const replyFrames = requester.sock.drain();
    expect(replyFrames).toHaveLength(1);

    const mirror = new Y.Doc();
    resources.push(mirror);
    const applied = applySyncFrame(first(replyFrames), mirror);
    expect(applied.messageType).toBe(WS_MESSAGE.SYNC);
    expect(applied.syncType).toBe(syncProtocol.messageYjsSyncStep2);
    expect(mirror.getText(TEXT_KEY).toString()).toBe('hello');
    expect(bystander.sock.drain()).toHaveLength(0);
  });

  it('applies editor updates, broadcasts them to everyone, stores gzip bytes and publishes once', async () => {
    const { room, host } = createRoom();
    const editor = join(room);
    const viewer = join(room, { canWrite: false, role: 'viewer' });
    editor.sock.drain();
    viewer.sock.drain();

    const { doc: clientDoc, update } = buildUpdate((doc) => {
      doc.getText(TEXT_KEY).insert(0, 'hello');
    });
    resources.push(clientDoc);

    room.handleMessage(editor.ws, Buffer.from(syncUpdateFrame(update)));

    expect(room.doc.getText(TEXT_KEY).toString()).toBe('hello');

    // The update is broadcast to every connection, including the sender.
    for (const [label, sock] of [
      ['editor', editor.sock],
      ['viewer', viewer.sock],
    ] as const) {
      const frames = sock.drain();
      expect(frames, label).toHaveLength(1);
      const mirror = new Y.Doc();
      resources.push(mirror);
      const applied = applySyncFrame(first(frames), mirror);
      expect(applied.messageType, label).toBe(WS_MESSAGE.SYNC);
      expect(applied.syncType, label).toBe(syncProtocol.messageYjsUpdate);
      expect(mirror.getText(TEXT_KEY).toString(), label).toBe('hello');
    }

    await room.persistence.flush();

    // One gzip-compressed delta was appended for this epoch.
    expect(host.appendQueries).toHaveLength(1);
    const append = first(host.appendQueries);
    expect(append.sql).toBe(APPEND_DELTA_SQL);
    expect(append.params[0]).toBe(DOC_ID);
    expect(append.params[1]).toBe(0);
    const compressed = append.params[2];
    expect(Buffer.isBuffer(compressed)).toBe(true);
    expect(gunzipSync(compressed as Buffer).equals(Buffer.from(update))).toBe(true);

    // ...and the update was published once, after Postgres assigned seq 1.
    expect(host.published).toHaveLength(1);
    const published = first(host.published);
    expect(published.docId).toBe(DOC_ID);
    expect(published.seq).toBe(1);
    expect(Buffer.from(published.update).equals(Buffer.from(update))).toBe(true);
    expect(room.persistence.contiguousSeq).toBe(1);
    expect(host.events).toEqual([]);
  });

  it('drops SyncStep2 and update frames from viewers while still answering their SyncStep1', () => {
    const { room, host } = createRoom({ seedText: 'hello' });
    const viewer = join(room, { canWrite: false, role: 'viewer' });
    viewer.sock.drain();

    const { doc: clientDoc, update } = buildUpdate((doc) => {
      doc.getText(TEXT_KEY).insert(0, 'hacked');
    });
    resources.push(clientDoc);

    room.handleMessage(viewer.ws, Buffer.from(syncUpdateFrame(update)));
    room.handleMessage(viewer.ws, Buffer.from(syncStep2Frame(update)));

    // The viewer's edits never reach the document, other sockets or storage.
    expect(room.doc.getText(TEXT_KEY).toString()).toBe('hello');
    expect(viewer.sock.drain()).toHaveLength(0);
    expect(host.appendQueries).toHaveLength(0);
    expect(host.published).toHaveLength(0);

    // Read access is still granted: the viewer's SyncStep1 is answered.
    room.handleMessage(viewer.ws, Buffer.from(syncStep1Frame(clientDoc)));
    const replyFrames = viewer.sock.drain();
    expect(replyFrames).toHaveLength(1);
    const mirror = new Y.Doc();
    resources.push(mirror);
    expect(applySyncFrame(first(replyFrames), mirror).syncType).toBe(
      syncProtocol.messageYjsSyncStep2,
    );
    expect(mirror.getText(TEXT_KEY).toString()).toBe('hello');
    expect(room.doc.getText(TEXT_KEY).toString()).toBe('hello');
  });

  it('applies REMOTE_ORIGIN updates to local sockets without re-persisting or re-publishing', async () => {
    const { room, host } = createRoom();
    const local = join(room);
    local.sock.drain();

    const { doc: remoteDoc, update } = buildUpdate((doc) => {
      doc.getText(TEXT_KEY).insert(0, 'from-replica-b');
    });
    resources.push(remoteDoc);

    Y.applyUpdate(room.doc, update, REMOTE_ORIGIN);
    expect(room.doc.getText(TEXT_KEY).toString()).toBe('from-replica-b');

    const frames = local.sock.drain();
    expect(frames).toHaveLength(1);
    const mirror = new Y.Doc();
    resources.push(mirror);
    const applied = applySyncFrame(first(frames), mirror);
    expect(applied.syncType).toBe(syncProtocol.messageYjsUpdate);
    expect(mirror.getText(TEXT_KEY).toString()).toBe('from-replica-b');

    await room.persistence.flush();
    expect(host.appendQueries).toHaveLength(0);
    expect(host.published).toHaveLength(0);
    expect(host.events).toEqual([]);
  });

  it('replays frames buffered before the connection becomes ready, in order', () => {
    const { room } = createRoom();
    const pending = join(room, {
      ready: false,
      pendingMessages: [Buffer.from(pingFrame('from-join-args'))],
    });
    pending.sock.drain();

    // Not ready yet: runtime frames are queued and nothing is echoed.
    room.handleMessage(pending.ws, Buffer.from(pingFrame('runtime-1')));
    room.handleMessage(pending.ws, Buffer.from(pingFrame('runtime-2')));
    expect(pending.sock.drain()).toHaveLength(0);

    room.setReady(pending.ws);
    const echoed = pending.sock.drain();
    expect(echoed.map((frame) => Buffer.from(frame).subarray(1).toString('utf8'))).toEqual([
      'from-join-args',
      'runtime-1',
      'runtime-2',
    ]);
  });
});

describe('Room awareness and ping', () => {
  it('relays local awareness to sockets and Redis, applies remote awareness without echo, and cleans up on leave', () => {
    const { room, host } = createRoom();
    const alice = join(room);
    const bob = join(room);
    const viewer = join(room, { canWrite: false, role: 'viewer' });
    alice.sock.drain();
    bob.sock.drain();
    viewer.sock.drain();

    const aliceDoc = new Y.Doc();
    const aliceAw = new awarenessProtocol.Awareness(aliceDoc);
    resources.push(aliceAw, aliceDoc);
    aliceAw.setLocalStateField('user', { name: 'Alice' });
    const alicePayload = awarenessProtocol.encodeAwarenessUpdate(aliceAw, [aliceAw.clientID]);

    room.handleMessage(alice.ws, Buffer.from(awarenessFrame(alicePayload)));

    expect(room.awareness.getStates().get(aliceAw.clientID)).toMatchObject({
      user: { name: 'Alice' },
    });
    expect(host.awarenessPublished).toHaveLength(1);
    expect(
      Buffer.from(first(host.awarenessPublished).payload).equals(Buffer.from(alicePayload)),
    ).toBe(true);

    // Every local socket (sender, peer and viewer) receives the awareness frame.
    for (const sock of [alice.sock, bob.sock, viewer.sock]) {
      const frames = sock.drain();
      expect(frames).toHaveLength(1);
      const { messageType, decoder } = readFrame(first(frames));
      expect(messageType).toBe(WS_MESSAGE.AWARENESS);
      expect(
        awarenessUpdateFrom(decoding.readVarUint8Array(decoder), aliceAw.clientID),
      ).toMatchObject({ user: { name: 'Alice' } });
    }

    // A connection that joins later immediately receives the current states.
    const late = join(room);
    const lateFrames = late.sock.drain();
    expect(lateFrames).toHaveLength(2);
    expect(readFrame(first(lateFrames)).messageType).toBe(WS_MESSAGE.SYNC);
    const lateAwarenessFrame = readFrame(lateFrames[1] ?? new Uint8Array());
    expect(lateAwarenessFrame.messageType).toBe(WS_MESSAGE.AWARENESS);
    expect(
      awarenessUpdateFrom(decoding.readVarUint8Array(lateAwarenessFrame.decoder), aliceAw.clientID),
    ).toMatchObject({ user: { name: 'Alice' } });

    // QUERY_AWARENESS returns the full awareness state to the requesting socket.
    room.handleMessage(bob.ws, Buffer.from(queryAwarenessFrame()));
    const queried = bob.sock.drain();
    expect(queried).toHaveLength(1);
    const queryFrame = readFrame(first(queried));
    expect(queryFrame.messageType).toBe(WS_MESSAGE.AWARENESS);
    expect(
      awarenessUpdateFrom(decoding.readVarUint8Array(queryFrame.decoder), aliceAw.clientID),
    ).toMatchObject({ user: { name: 'Alice' } });

    // Awareness from another replica is applied and broadcast, never re-published.
    const remoteDoc = new Y.Doc();
    const remoteAw = new awarenessProtocol.Awareness(remoteDoc);
    resources.push(remoteAw, remoteDoc);
    remoteAw.setLocalStateField('user', { name: 'Remote' });
    const remotePayload = awarenessProtocol.encodeAwarenessUpdate(remoteAw, [remoteAw.clientID]);

    room.applyRemoteAwareness(remotePayload);

    expect(room.awareness.getStates().get(remoteAw.clientID)).toMatchObject({
      user: { name: 'Remote' },
    });
    expect(host.awarenessPublished).toHaveLength(1);
    const bobFrames = bob.sock.drain();
    expect(bobFrames).toHaveLength(1);
    const bobAwareness = readFrame(first(bobFrames));
    expect(bobAwareness.messageType).toBe(WS_MESSAGE.AWARENESS);
    expect(
      awarenessUpdateFrom(decoding.readVarUint8Array(bobAwareness.decoder), remoteAw.clientID),
    ).toMatchObject({ user: { name: 'Remote' } });
    alice.sock.drain();
    viewer.sock.drain();
    late.sock.drain();

    // Viewers may publish presence: awareness never touches the Y.Doc.
    const viewerDoc = new Y.Doc();
    const viewerAw = new awarenessProtocol.Awareness(viewerDoc);
    resources.push(viewerAw, viewerDoc);
    viewerAw.setLocalStateField('cursor', { anchor: 3 });
    const viewerPayload = awarenessProtocol.encodeAwarenessUpdate(viewerAw, [viewerAw.clientID]);
    room.handleMessage(viewer.ws, Buffer.from(awarenessFrame(viewerPayload)));
    expect(room.awareness.getStates().get(viewerAw.clientID)).toMatchObject({
      cursor: { anchor: 3 },
    });
    expect(host.awarenessPublished).toHaveLength(2);
    expect(host.appendQueries).toHaveLength(0);
    expect(room.doc.getText(TEXT_KEY).toString()).toBe('');
    // Every connected socket received the viewer's awareness frame.
    for (const sock of [alice.sock, bob.sock, viewer.sock, late.sock]) {
      expect(sock.drain()).toHaveLength(1);
    }

    // Disconnecting removes the states that connection controlled and publishes it.
    room.leave(alice.ws);
    expect(room.awareness.getStates().has(aliceAw.clientID)).toBe(false);
    expect(host.awarenessPublished).toHaveLength(3);
    expect(room.connectionCount).toBe(3); // bob, viewer, late
    expect(host.metrics.activeConnections()).toBe(3);

    const removalFrames = bob.sock.drain();
    expect(removalFrames).toHaveLength(1);
    const removal = readFrame(first(removalFrames));
    expect(removal.messageType).toBe(WS_MESSAGE.AWARENESS);
    const removalPayload = decoding.readVarUint8Array(removal.decoder);

    const checkerDoc = new Y.Doc();
    const checkerAw = new awarenessProtocol.Awareness(checkerDoc);
    awarenessProtocol.applyAwarenessUpdate(checkerAw, alicePayload, 'test');
    expect(checkerAw.getStates().has(aliceAw.clientID)).toBe(true);
    awarenessProtocol.applyAwarenessUpdate(checkerAw, removalPayload, 'test');
    expect(checkerAw.getStates().has(aliceAw.clientID)).toBe(false);
    checkerAw.destroy();
    checkerDoc.destroy();
  });

  it('echoes PING frames byte-for-byte only to the sender', async () => {
    const { room, host } = createRoom();
    const a = join(room);
    const b = join(room);
    a.sock.drain();
    b.sock.drain();

    const ping = pingFrame('nonce-42');
    room.handleMessage(a.ws, Buffer.from(ping));

    const echoed = a.sock.drain();
    expect(echoed).toHaveLength(1);
    expect(Array.from(first(echoed))).toEqual(Array.from(ping));
    expect(b.sock.drain()).toHaveLength(0);
    expect(host.appendQueries).toHaveLength(0);
    expect(host.published).toHaveLength(0);

    const text = await host.metrics.registry.metrics();
    expect(text).toContain('ws_messages_total{type="ping"} 1');
  });

  it('closes a connection with 1008 once its token bucket is exhausted', async () => {
    const { room, host } = createRoom();
    const limited = join(room, { capacity: 1, refillPerSec: 0.0001 });
    const other = join(room);
    limited.sock.drain();
    other.sock.drain();

    room.handleMessage(limited.ws, Buffer.from(pingFrame('one')));
    expect(limited.sock.drain()).toHaveLength(1);
    expect(limited.sock.closes).toHaveLength(0);

    room.handleMessage(limited.ws, Buffer.from(pingFrame('two')));
    expect(limited.sock.drain()).toHaveLength(0);
    expect(limited.sock.closes).toEqual([
      { code: WS_CLOSE.RATE_LIMITED, reason: WS_CLOSE_REASON.RATE_LIMITED },
    ]);
    expect(other.sock.closes).toHaveLength(0);
    expect(other.sock.drain()).toHaveLength(0);
    // The map entry is removed when the socket's close event calls leave().
    expect(room.connectionCount).toBe(2);

    const text = await host.metrics.registry.metrics();
    expect(text).toContain('ws_connections_rejected_total{reason="rate_limited"} 1');
  });
});

describe('Room robustness', () => {
  it('ignores malformed frames without crashing or mutating the document', () => {
    const { room, host } = createRoom({ seedText: 'hello' });
    const editor = join(room);
    editor.sock.drain();

    const malformed: Uint8Array[] = [
      new Uint8Array(0), // empty frame
      Uint8Array.from([0x80]), // truncated varUint message type
      Uint8Array.from([WS_MESSAGE.SYNC]), // missing sync subtype
      Uint8Array.from([WS_MESSAGE.SYNC, syncProtocol.messageYjsSyncStep1]), // step1 without vector
      Uint8Array.from([WS_MESSAGE.SYNC, 99, 1, 2, 3]), // unknown sync subtype
      Uint8Array.from([WS_MESSAGE.SYNC, syncProtocol.messageYjsUpdate, 200]), // truncated update
      Uint8Array.from([WS_MESSAGE.SYNC, syncProtocol.messageYjsUpdate, 1, 0xff]), // invalid Yjs update
      Uint8Array.from([WS_MESSAGE.AWARENESS]), // awareness without payload
      Uint8Array.from([WS_MESSAGE.AWARENESS, 5, 1, 2]), // awareness past the buffer end
      Uint8Array.from([250, 1, 2, 3]), // unknown message type
    ];

    for (const frame of malformed) {
      expect(() => room.handleMessage(editor.ws, Buffer.from(frame)), String(frame)).not.toThrow();
    }

    expect(room.doc.getText(TEXT_KEY).toString()).toBe('hello');
    expect(editor.sock.closes).toHaveLength(0);
    expect(editor.sock.drain()).toHaveLength(0);
    expect(host.appendQueries).toHaveLength(0);
    expect(host.published).toHaveLength(0);
    expect(room.connectionCount).toBe(1);
    // Decoding errors and Yjs rejections are logged, never thrown.
    expect(host.logger.warns.length).toBeGreaterThanOrEqual(5);

    // Valid traffic still works after the garbage.
    const ping = pingFrame('still-alive');
    room.handleMessage(editor.ws, Buffer.from(ping));
    const echoed = editor.sock.drain();
    expect(echoed).toHaveLength(1);
    expect(Array.from(first(echoed))).toEqual(Array.from(ping));
  });
});
