import { afterEach, describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import type { Pool } from 'pg';
import { APPEND_DELTA_SQL, type SnapshotStore } from '@collab/backend-core';
import { WS_CLOSE, WS_CLOSE_REASON, WS_MESSAGE } from '@collab/shared';
import { createMetrics } from '../../src/metrics';
import type { PersistenceLogger } from '../../src/persistence';
import { TokenBucket } from '../../src/rate-limit';
import type { Room } from '../../src/room';
import { RoomManager, RoomUnavailableError } from '../../src/rooms';
import {
  FakeSocket,
  TEXT_KEY,
  awarenessFrame,
  buildUpdate,
  syncUpdateFrame,
} from './fakes';

const DOC_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DOC_ID = '33333333-3333-4333-8333-333333333333';
const MANAGER_INSTANCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_INSTANCE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function first<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('expected at least one item');
  return item;
}

const silentLogger: PersistenceLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface FakeDocState {
  epoch: number;
  compactedSeq: number;
  updateSeq: number;
  deltas: { seq: number; data: Buffer }[];
  /** epoch -> latest snapshot s3 key */
  snapshotKeys: Map<number, string>;
}

interface FakeBackend {
  pool: Pool;
  snapshotStore: SnapshotStore;
  documents: Map<string, FakeDocState>;
  objects: Map<string, Uint8Array>;
  stats: { loadCalls: number; appendCalls: number };
}

/**
 * In-memory stand-in for PostgreSQL + S3 covering exactly the queries issued by
 * `loadRoomState`, `APPEND_DELTA_SQL` and the snapshot store.
 */
function createFakeBackend(): FakeBackend {
  const documents = new Map<string, FakeDocState>();
  const objects = new Map<string, Uint8Array>();
  const stats = { loadCalls: 0, appendCalls: 0 };

  const client = {
    async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> {
      const text = sql.replace(/\s+/g, ' ').trim();

      if (text === 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY') {
        return { rows: [] };
      }
      if (text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] };

      if (text.startsWith('SELECT epoch, compacted_seq, update_seq FROM documents WHERE id = $1')) {
        stats.loadCalls += 1;
        const doc = documents.get(String(params[0]));
        if (!doc) return { rows: [] };
        return {
          rows: [
            {
              epoch: doc.epoch,
              compacted_seq: String(doc.compactedSeq),
              update_seq: String(doc.updateSeq),
            },
          ],
        };
      }

      if (
        text.startsWith(
          'SELECT s3_key FROM snapshots WHERE document_id = $1 AND epoch = $2 ORDER BY version DESC LIMIT 1',
        )
      ) {
        const doc = documents.get(String(params[0]));
        const key = doc?.snapshotKeys.get(Number(params[1]));
        return { rows: key === undefined ? [] : [{ s3_key: key }] };
      }

      if (
        text.startsWith(
          'SELECT seq, update_data FROM document_updates WHERE document_id = $1 AND epoch = $2 AND seq > $3 ORDER BY seq ASC',
        )
      ) {
        const doc = documents.get(String(params[0]));
        if (!doc || doc.epoch !== Number(params[1])) return { rows: [] };
        const after = Number(params[2]);
        return {
          rows: doc.deltas
            .filter((delta) => delta.seq > after)
            .sort((a, b) => a.seq - b.seq)
            .map((delta) => ({ seq: String(delta.seq), update_data: delta.data })),
        };
      }

      throw new Error(`Unexpected SQL in fake pg client: ${text}`);
    },
    release(): void {
      // Nothing to release.
    },
  };

  const pool = {
    async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> {
      if (sql !== APPEND_DELTA_SQL) throw new Error(`Unexpected pool SQL in fake pg: ${sql}`);
      stats.appendCalls += 1;
      const docId = String(params[0]);
      const epoch = Number(params[1]);
      const data = params[2];
      const doc = documents.get(docId);
      // Mirrors the epoch fence in APPEND_DELTA_SQL: zero rows when no match.
      if (!doc || doc.epoch !== epoch) return { rows: [] };
      doc.updateSeq += 1;
      doc.deltas.push({ seq: doc.updateSeq, data: Buffer.from(data as Uint8Array) });
      return { rows: [{ seq: String(doc.updateSeq) }] };
    },
    connect: async () => client,
  } as unknown as Pool;

  const snapshotStore: SnapshotStore = {
    ensureBucket: async () => undefined,
    put: async (key, data) => {
      objects.set(key, Uint8Array.from(data));
    },
    get: async (key) => {
      const object = objects.get(key);
      if (!object) throw new Error(`missing fake snapshot object ${key}`);
      return object;
    },
    delete: async (key) => {
      objects.delete(key);
    },
  };

  return { pool, snapshotStore, documents, objects, stats };
}

interface SeedSpec {
  epoch: number;
  compactedSeq: number;
  updateSeq: number;
  /** Full state stored as the latest snapshot for `epoch`. */
  snapshotVersion?: number;
  snapshotText?: string;
  /** One delta per entry, starting at seq compactedSeq + 1. */
  deltaTexts?: string[];
}

function seedRoomState(backend: FakeBackend, docId: string, spec: SeedSpec): void {
  let current: Uint8Array | undefined;

  if (spec.snapshotText !== undefined) {
    const snapDoc = new Y.Doc();
    snapDoc.getText(TEXT_KEY).insert(0, spec.snapshotText);
    current = Y.encodeStateAsUpdate(snapDoc);
    snapDoc.destroy();
  }

  const snapshotKeys = new Map<number, string>();
  if (spec.snapshotVersion !== undefined && current !== undefined) {
    const key = `documents/${docId}/snapshots/v${spec.snapshotVersion}.bin`;
    backend.objects.set(key, current);
    snapshotKeys.set(spec.epoch, key);
  }

  const deltas: { seq: number; data: Buffer }[] = [];
  let seq = spec.compactedSeq;
  for (const text of spec.deltaTexts ?? []) {
    const doc = new Y.Doc();
    if (current) Y.applyUpdate(doc, current);
    let captured: Uint8Array | undefined;
    const onUpdate = (update: Uint8Array): void => {
      captured = update;
    };
    doc.on('update', onUpdate);
    const ytext = doc.getText(TEXT_KEY);
    ytext.insert(ytext.length, text);
    doc.off('update', onUpdate);
    if (!captured) {
      doc.destroy();
      throw new Error('seed delta did not produce a Yjs update');
    }
    seq += 1;
    deltas.push({ seq, data: gzipSync(captured) });
    current = Y.encodeStateAsUpdate(doc);
    doc.destroy();
  }

  if (seq !== spec.updateSeq) {
    throw new Error(`seed spec mismatch: updateSeq ${spec.updateSeq} but deltas reached ${seq}`);
  }

  backend.documents.set(docId, {
    epoch: spec.epoch,
    compactedSeq: spec.compactedSeq,
    updateSeq: spec.updateSeq,
    deltas,
    snapshotKeys,
  });
}

/** Simulate the REST API's restore transaction: rotate epoch, new snapshot, counters reset. */
function restoreInBackend(backend: FakeBackend, docId: string, text: string, version: number): void {
  const doc = backend.documents.get(docId);
  if (!doc) throw new Error(`missing fake document ${docId}`);
  const stateDoc = new Y.Doc();
  stateDoc.getText(TEXT_KEY).insert(0, text);
  const bytes = Y.encodeStateAsUpdate(stateDoc);
  stateDoc.destroy();

  const key = `documents/${docId}/snapshots/v${version}.bin`;
  backend.objects.set(key, bytes);
  doc.epoch += 1;
  doc.compactedSeq = 0;
  doc.updateSeq = 0;
  doc.deltas = [];
  doc.snapshotKeys = new Map([[doc.epoch, key]]);
}

const managers: RoomManager[] = [];
const resources: { destroy(): void }[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    manager.closeAll(WS_CLOSE.GOING_AWAY, 'test_teardown');
    await manager.flushAll(1_000);
  }
  for (const resource of resources.splice(0)) resource.destroy();
});

function createManager(
  backend: FakeBackend,
  options: { instanceId?: string; threshold?: number; idleMs?: number } = {},
) {
  const published: { docId: string; seq: number; update: Uint8Array }[] = [];
  const awarenessPublished: { docId: string; payload: Uint8Array }[] = [];
  const manager = new RoomManager({
    pool: backend.pool,
    snapshotStore: backend.snapshotStore,
    metrics: createMetrics(),
    logger: silentLogger,
    instanceId: options.instanceId ?? MANAGER_INSTANCE_ID,
    snapshotUpdateThreshold: options.threshold ?? 1000,
    snapshotIdleMs: options.idleMs ?? 60_000,
    publishDocUpdate: async (docId, seq, update) => {
      published.push({ docId, seq, update: Uint8Array.from(update) });
    },
    publishAwareness: (docId, awarenessUpdate) => {
      awarenessPublished.push({ docId, payload: Uint8Array.from(awarenessUpdate) });
    },
  });
  managers.push(manager);
  return { manager, published, awarenessPublished };
}

function joinRoom(room: Room): FakeSocket {
  const sock = new FakeSocket();
  room.join(sock.asWebSocket(), {
    userId: 'user-1',
    role: 'editor',
    canWrite: true,
    bucket: new TokenBucket(1_000, 1_000),
  });
  room.setReady(sock.asWebSocket());
  sock.drain();
  return sock;
}

describe('RoomManager lifecycle', () => {
  it('loads snapshot + deltas once, dedupes concurrent getOrCreate calls and seeds the watermarks', async () => {
    const backend = createFakeBackend();
    seedRoomState(backend, DOC_ID, {
      epoch: 0,
      compactedSeq: 2,
      updateSeq: 4,
      snapshotVersion: 1,
      snapshotText: 'snap',
      deltaTexts: ['3', '4'],
    });
    const { manager } = createManager(backend);

    const [a, b] = await Promise.all([manager.getOrCreate(DOC_ID, 0), manager.getOrCreate(DOC_ID, 0)]);

    expect(a).toBe(b);
    expect(manager.size).toBe(1);
    expect(manager.getRoom(DOC_ID)).toBe(a);
    expect(a.epoch).toBe(0);
    expect(a.doc.getText(TEXT_KEY).toString()).toBe('snap34');
    // Loaded deltas are contiguous (compactedSeq+1 .. updateSeq) and already applied.
    expect(a.persistence.contiguousSeq).toBe(4);
    expect(a.persistence.lastCompactedSeq).toBe(2);
    // Concurrent joins shared a single read transaction.
    expect(backend.stats.loadCalls).toBe(1);
  });

  it('rejects with RoomUnavailableError when the document is missing or at another epoch', async () => {
    const backend = createFakeBackend();
    seedRoomState(backend, DOC_ID, { epoch: 2, compactedSeq: 0, updateSeq: 0 });
    const { manager } = createManager(backend);

    await expect(manager.getOrCreate(DOC_ID, 1)).rejects.toBeInstanceOf(RoomUnavailableError);
    await expect(manager.getOrCreate(OTHER_DOC_ID, 0)).rejects.toBeInstanceOf(RoomUnavailableError);
    expect(manager.size).toBe(0);
  });

  it('replaces a room whose epoch is older than the requested epoch, closing it with 4010 stale_epoch', async () => {
    const backend = createFakeBackend();
    seedRoomState(backend, DOC_ID, {
      epoch: 0,
      compactedSeq: 0,
      updateSeq: 0,
      snapshotVersion: 1,
      snapshotText: 'old',
    });
    const { manager } = createManager(backend);
    const oldRoom = await manager.getOrCreate(DOC_ID, 0);
    expect(oldRoom.doc.getText(TEXT_KEY).toString()).toBe('old');
    const sock = joinRoom(oldRoom);

    // Restore committed in Postgres before the control event is processed.
    restoreInBackend(backend, DOC_ID, 'restored', 2);

    const newRoom = await manager.getOrCreate(DOC_ID, 1);

    expect(newRoom).not.toBe(oldRoom);
    expect(newRoom.epoch).toBe(1);
    expect(newRoom.doc.getText(TEXT_KEY).toString()).toBe('restored');
    expect(manager.getRoom(DOC_ID)).toBe(newRoom);
    expect(oldRoom.isDestroyed).toBe(true);
    expect(sock.closes).toEqual([
      { code: WS_CLOSE.DOCUMENT_RESTORED, reason: WS_CLOSE_REASON.STALE_EPOCH },
    ]);
    await manager.flushAll(1_000);
    expect(oldRoom.isDestroyed).toBe(true);
  });
});

describe('RoomManager restore control events', () => {
  it('invalidates stale rooms with 4010 document_restored and ignores events for older epochs', async () => {
    const backend = createFakeBackend();
    seedRoomState(backend, DOC_ID, { epoch: 0, compactedSeq: 0, updateSeq: 0 });
    const { manager } = createManager(backend);
    const room = await manager.getOrCreate(DOC_ID, 0);
    const sock = joinRoom(room);

    // Duplicate / stale delivery for the epoch the room already has: no-op.
    manager.handleControlEvent({
      type: 'document-restored',
      docId: DOC_ID,
      epoch: 0,
      snapshotVersion: 1,
      restoredFromVersion: 1,
      restoredBy: 'user-1',
    });
    await manager.flushAll(500);
    expect(room.isDestroyed).toBe(false);
    expect(sock.closes).toHaveLength(0);

    // Restore to epoch 1 commits, then the gateway receives the control event.
    restoreInBackend(backend, DOC_ID, 'restored', 1);
    manager.handleControlEvent({
      type: 'document-restored',
      docId: DOC_ID,
      epoch: 1,
      snapshotVersion: 1,
      restoredFromVersion: 1,
      restoredBy: 'user-1',
    });

    // Removed from the registry before any teardown work; clients told to resync.
    expect(manager.getRoom(DOC_ID)).toBeUndefined();
    expect(sock.closes).toEqual([
      { code: WS_CLOSE.DOCUMENT_RESTORED, reason: WS_CLOSE_REASON.DOCUMENT_RESTORED },
    ]);
    expect(room.isDestroyed).toBe(true);
    await manager.flushAll(1_000);

    // A join carrying the pre-restore epoch transparently opens the announced epoch.
    const fresh = await manager.getOrCreate(DOC_ID, 0);
    expect(fresh.epoch).toBe(1);
    expect(fresh.doc.getText(TEXT_KEY).toString()).toBe('restored');
  });
});

describe('RoomManager replication (Redis Pub/Sub dispatch)', () => {
  it('applies remote updates and awareness without re-persisting or echoing, and ignores its own origin', async () => {
    const backend = createFakeBackend();
    seedRoomState(backend, DOC_ID, { epoch: 0, compactedSeq: 0, updateSeq: 0 });
    const { manager, published, awarenessPublished } = createManager(backend);
    const room = await manager.getOrCreate(DOC_ID, 0);
    const local = joinRoom(room);

    // --- Doc updates ---------------------------------------------------------
    const remoteUpdate = buildUpdate((doc) => {
      doc.getText(TEXT_KEY).insert(0, 'remote');
    });
    resources.push(remoteUpdate.doc);

    // Own-origin message (would be an echo): ignored entirely.
    manager.handleRemoteDocUpdate(DOC_ID, MANAGER_INSTANCE_ID, 1, remoteUpdate.update);
    expect(room.doc.getText(TEXT_KEY).toString()).toBe('');
    expect(local.drain()).toHaveLength(0);
    expect(room.persistence.contiguousSeq).toBe(0);

    // Update from the other replica: applied + fanned out locally, not persisted/published.
    manager.handleRemoteDocUpdate(DOC_ID, OTHER_INSTANCE_ID, 1, remoteUpdate.update);
    expect(room.doc.getText(TEXT_KEY).toString()).toBe('remote');
    const remoteFrames = local.drain();
    expect(remoteFrames).toHaveLength(1);

    const mirror = new Y.Doc();
    resources.push(mirror);
    const frameDecoder = decoding.createDecoder(first(remoteFrames));
    expect(decoding.readVarUint(frameDecoder)).toBe(WS_MESSAGE.SYNC);
    const replyEncoder = encoding.createEncoder();
    encoding.writeVarUint(replyEncoder, WS_MESSAGE.SYNC);
    expect(syncProtocol.readSyncMessage(frameDecoder, replyEncoder, mirror, 'test')).toBe(
      syncProtocol.messageYjsUpdate,
    );
    expect(mirror.getText(TEXT_KEY).toString()).toBe('remote');

    await room.persistence.flush();
    expect(backend.stats.appendCalls).toBe(0);
    expect(published).toHaveLength(0);
    expect(room.persistence.contiguousSeq).toBe(1);

    // --- Local edit on this replica -----------------------------------------
    // Postgres already handed seq 1 to the remote replica's update.
    const docState = backend.documents.get(DOC_ID);
    if (!docState) throw new Error('fake document missing');
    docState.updateSeq = 1;

    // The client builds its edit on top of the room state it has synced.
    const localEditDoc = new Y.Doc();
    Y.applyUpdate(localEditDoc, Y.encodeStateAsUpdate(room.doc));
    let localUpdate: Uint8Array | undefined;
    const onLocalUpdate = (update: Uint8Array): void => {
      localUpdate = update;
    };
    localEditDoc.on('update', onLocalUpdate);
    const localText = localEditDoc.getText(TEXT_KEY);
    localText.insert(localText.length, ' local');
    localEditDoc.off('update', onLocalUpdate);
    if (!localUpdate) throw new Error('local edit produced no update');

    local.drain();
    room.handleMessage(local.asWebSocket(), Buffer.from(syncUpdateFrame(localUpdate)));
    expect(room.doc.getText(TEXT_KEY).toString()).toBe('remote local');
    await room.persistence.flush();

    expect(backend.stats.appendCalls).toBe(1);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ docId: DOC_ID, seq: 2 });
    expect(Buffer.from(first(published).update).equals(Buffer.from(localUpdate))).toBe(true);
    expect(room.persistence.contiguousSeq).toBe(2);
    expect(local.drain()).toHaveLength(1); // broadcast to the local socket

    // A later remote update (seq 3) again must not be appended or re-published.
    const thirdUpdate = buildUpdate((doc) => {
      doc.getText(TEXT_KEY).insert(0, 'R3 ');
    });
    resources.push(thirdUpdate.doc);
    manager.handleRemoteDocUpdate(DOC_ID, OTHER_INSTANCE_ID, 3, thirdUpdate.update);
    await room.persistence.flush();

    expect(room.doc.getText(TEXT_KEY).toString()).toContain('R3 ');
    expect(room.persistence.contiguousSeq).toBe(3);
    expect(backend.stats.appendCalls).toBe(1);
    expect(published).toHaveLength(1);
    expect(local.drain()).toHaveLength(1);

    // Await no dangling promises before moving on to awareness.
    await Promise.resolve();

    // --- Awareness -----------------------------------------------------------
    const remoteClientDoc = new Y.Doc();
    const remoteAwareness = new awarenessProtocol.Awareness(remoteClientDoc);
    resources.push(remoteAwareness, remoteClientDoc);
    remoteAwareness.setLocalStateField('user', { name: 'Remote' });
    const payload = awarenessProtocol.encodeAwarenessUpdate(remoteAwareness, [
      remoteAwareness.clientID,
    ]);

    // Own-origin awareness is ignored.
    manager.handleRemoteAwareness(DOC_ID, MANAGER_INSTANCE_ID, payload);
    expect(room.awareness.getStates().has(remoteAwareness.clientID)).toBe(false);
    expect(local.drain()).toHaveLength(0);

    // Remote awareness is applied and broadcast to local sockets without re-publish.
    manager.handleRemoteAwareness(DOC_ID, OTHER_INSTANCE_ID, payload);
    expect(room.awareness.getStates().get(remoteAwareness.clientID)).toMatchObject({
      user: { name: 'Remote' },
    });
    const awarenessFrames = local.drain();
    expect(awarenessFrames).toHaveLength(1);
    const awarenessDecoder = decoding.createDecoder(first(awarenessFrames));
    expect(decoding.readVarUint(awarenessDecoder)).toBe(WS_MESSAGE.AWARENESS);

    // Awareness never touches the Y.Doc or durable storage.
    expect(backend.stats.appendCalls).toBe(1);
    expect(published).toHaveLength(1);
    expect(awarenessPublished).toHaveLength(0);

    // Local awareness sent by a socket is published exactly once.
    const localAwarenessDoc = new Y.Doc();
    const localAwareness = new awarenessProtocol.Awareness(localAwarenessDoc);
    resources.push(localAwareness, localAwarenessDoc);
    localAwareness.setLocalStateField('user', { name: 'Local' });
    const localPayload = awarenessProtocol.encodeAwarenessUpdate(localAwareness, [
      localAwareness.clientID,
    ]);
    room.handleMessage(local.asWebSocket(), Buffer.from(awarenessFrame(localPayload)));
    expect(awarenessPublished).toHaveLength(1);
    expect(room.awareness.getStates().get(localAwareness.clientID)).toMatchObject({
      user: { name: 'Local' },
    });
  });
});
