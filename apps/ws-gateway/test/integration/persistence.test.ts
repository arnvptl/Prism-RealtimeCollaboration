/**
 * Integration tests for the durable / multi-replica half of the gateway:
 * Redis Pub/Sub fan-out across two replicas (updates + awareness, echo
 * prevention), threshold and idle snapshot compaction into S3/MinIO, reload
 * from snapshot + remaining deltas, and snapshot-restore epoch fencing.
 *
 * Needs Postgres (`*_test` database), Redis and MinIO/S3 (see ./README.md).
 */
import { performance } from 'node:perf_hooks';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { WS_CLOSE, WS_CLOSE_REASON } from '@collab/shared';
import {
  TestClient,
  TEXT_KEY,
  createDocument,
  createUser,
  documentWsUrl,
  first,
  getDocumentCounters,
  grantRole,
  listDocumentUpdates,
  listSnapshotRows,
  publishRestoreEvent,
  setupHarness,
  sha256Hex,
  signTestToken,
  simulateRestore,
  sleep,
  startGateway,
  tryAppendDelta,
  waitFor,
  withTimeout,
  type Harness,
  type RunningGateway,
  type SeededUser,
} from './helpers';

/** Generous guard for the local-Docker happy path (measured: single-digit ms). */
const CROSS_REPLICA_LATENCY_BUDGET_MS = 250;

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

describe('multi-replica synchronization', () => {
  it('fans out updates and awareness across two replicas without echo re-application', async () => {
    const owner: SeededUser = await createUser(harness, { displayName: 'Alice' });
    const editor: SeededUser = await createUser(harness, { displayName: 'Bob' });
    const doc = await createDocument(harness, owner.id);
    await grantRole(harness, {
      docId: doc.id,
      userId: editor.id,
      role: 'editor',
      grantedBy: owner.id,
    });

    const gatewayA = await launchGateway();
    const gatewayB = await launchGateway();
    expect(gatewayA.config.instanceId).not.toBe(gatewayB.config.instanceId);

    const alice = await connect(documentWsUrl(gatewayA, doc.id, await signTestToken(owner.id)));
    const bob = await connect(documentWsUrl(gatewayB, doc.id, await signTestToken(editor.id)));

    // Both replicas have loaded a room for the document.
    await waitFor(
      () => (gatewayA.gateway.roomManager.getRoom(doc.id) ? true : null),
      'room on replica A',
    );
    await waitFor(
      () => (gatewayB.gateway.roomManager.getRoom(doc.id) ? true : null),
      'room on replica B',
    );

    // An edit applied on replica A must reach the client on replica B.
    const startedAt = performance.now();
    alice.edit((ydoc) => {
      ydoc.getText(TEXT_KEY).insert(0, 'cross-replica');
    });
    await bob.waitForText('cross-replica', 2_000);
    const fanOutMs = performance.now() - startedAt;
    console.info(`[ws-gateway integration] cross-replica fan-out: ${fanOutMs.toFixed(1)}ms`);
    expect(fanOutMs).toBeLessThan(CROSS_REPLICA_LATENCY_BUDGET_MS);
    expect(alice.getText()).toBe('cross-replica');

    // Replica B applied the update with the remote origin and must NOT append
    // or publish it again: exactly one delta / sequence number exists.
    await waitFor(async () => {
      const counters = await getDocumentCounters(harness, doc.id);
      return counters.updateSeq === 1 ? counters : null;
    }, 'first update persisted with seq 1');
    await sleep(150);
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 1,
      compactedSeq: 0,
    });
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(1);

    // The reverse direction works too and gets the next global seq.
    bob.edit((ydoc) => {
      const text = ydoc.getText(TEXT_KEY);
      text.insert(text.length, ' + local-on-B');
    });
    await alice.waitForText('cross-replica + local-on-B', 2_000);
    await waitFor(async () => {
      const counters = await getDocumentCounters(harness, doc.id);
      return counters.updateSeq === 2 ? counters : null;
    }, 'second update persisted with seq 2');
    await sleep(150);
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 2,
      compactedSeq: 0,
    });
    expect((await listDocumentUpdates(harness, doc.id)).map((row) => Number(row.seq))).toEqual([
      1, 2,
    ]);

    // Awareness (presence/cursor) crosses replicas in both directions ...
    alice.awareness.setLocalStateField('user', { name: 'Alice', cursor: { anchor: 3 } });
    await waitFor(() => {
      const state = bob.awareness.getStates().get(alice.awareness.clientID);
      return state?.user?.name === 'Alice' ? state : null;
    }, 'bob to observe alice presence via replica B');

    bob.awareness.setLocalStateField('user', { name: 'Bob' });
    await waitFor(() => {
      const state = alice.awareness.getStates().get(bob.awareness.clientID);
      return state?.user?.name === 'Bob' ? state : null;
    }, 'alice to observe bob presence via replica A');

    // ... and never enters the Y.Doc or the durable update log.
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(2);
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 2,
      compactedSeq: 0,
    });

    // Disconnecting on replica A removes presence on replica B as well.
    await alice.dispose();
    await waitFor(
      () => (bob.awareness.getStates().has(alice.awareness.clientID) ? null : true),
      'alice presence removal on replica B',
    );
    expect(bob.getText()).toBe('cross-replica + local-on-B');
  });
});

describe('snapshot compaction and durable reload', () => {
  it('compacts at the update threshold into S3, deletes covered deltas, and reloads from snapshot + deltas', async () => {
    const owner = await createUser(harness);
    const doc = await createDocument(harness, owner.id);
    const token = await signTestToken(owner.id);

    const gatewayA = await launchGateway({
      SNAPSHOT_UPDATE_THRESHOLD: '5',
      SNAPSHOT_IDLE_MS: '60000',
    });
    const alice = await connect(documentWsUrl(gatewayA, doc.id, token));

    // Five separate transactions -> five Yjs updates -> five persisted deltas.
    const chunks = ['one\n', 'two\n', 'three\n', 'four\n', 'five\n'];
    for (const chunk of chunks) {
      alice.edit((ydoc) => {
        const text = ydoc.getText(TEXT_KEY);
        text.insert(text.length, chunk);
      });
    }
    const compactedText = chunks.join('');
    await alice.waitForText(compactedText);

    // The fifth applied update reaches the threshold and schedules compaction.
    await waitFor(async () => {
      const counters = await getDocumentCounters(harness, doc.id);
      return counters.updateSeq === 5 && counters.compactedSeq === 5 ? counters : null;
    }, 'threshold compaction to cover seq 1..5');

    const snapshots = await waitFor(async () => {
      const rows = await listSnapshotRows(harness, doc.id);
      return rows.length > 0 ? rows : null;
    }, 'snapshot row after threshold compaction');
    expect(snapshots).toHaveLength(1);
    const snapshot = first(snapshots);
    expect(snapshot.version).toBe(1);
    expect(snapshot.epoch).toBe(0);
    expect(snapshot.s3_key).toBe(`documents/${doc.id}/snapshots/v1.bin`);
    expect(snapshot.update_count).toBe(5);
    expect(Number(snapshot.byte_size)).toBeGreaterThan(0);
    expect(snapshot.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.state_vector).not.toBeNull();
    expect(snapshot.created_by).toBeNull();
    expect(snapshot.restored_from).toBeNull();

    // The S3/MinIO object matches the row metadata and rebuilds the text.
    const snapshotBytes = await harness.snapshotStore.get(snapshot.s3_key);
    expect(snapshotBytes.byteLength).toBe(Number(snapshot.byte_size));
    expect(sha256Hex(snapshotBytes)).toBe(snapshot.content_sha256);
    const fromSnapshot = new Y.Doc();
    Y.applyUpdate(fromSnapshot, snapshotBytes);
    expect(fromSnapshot.getText(TEXT_KEY).toString()).toBe(compactedText);
    expect(Buffer.from(Y.encodeStateVector(fromSnapshot))).toEqual(snapshot.state_vector);
    fromSnapshot.destroy();

    // Covered deltas were deleted in the same transaction as compacted_seq.
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(0);
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 5,
      compactedSeq: 5,
    });

    // One more edit becomes a gzip-compressed delta with seq 6 on top of v1.
    alice.edit((ydoc) => {
      const text = ydoc.getText(TEXT_KEY);
      text.insert(text.length, 'six\n');
    });
    const fullText = `${compactedText}six\n`;
    await alice.waitForText(fullText);

    const remaining = await waitFor(async () => {
      const rows = await listDocumentUpdates(harness, doc.id);
      return rows.length === 1 ? rows : null;
    }, 'post-snapshot delta seq 6');
    expect(remaining).toHaveLength(1);
    const deltaRow = first(remaining);
    expect(deltaRow.epoch).toBe(0);
    expect(Number(deltaRow.seq)).toBe(6);
    // Stored as gzip-compressed bytes that apply cleanly on the snapshot.
    expect(deltaRow.update_data[0]).toBe(0x1f);
    expect(deltaRow.update_data[1]).toBe(0x8b);
    const deltaDoc = new Y.Doc();
    Y.applyUpdate(deltaDoc, snapshotBytes);
    Y.applyUpdate(deltaDoc, gunzipSync(deltaRow.update_data));
    expect(deltaDoc.getText(TEXT_KEY).toString()).toBe(fullText);
    deltaDoc.destroy();
    expect(await listSnapshotRows(harness, doc.id)).toHaveLength(1);

    // Restart: a brand-new replica must rebuild the doc from snapshot + delta.
    await alice.dispose();
    await gatewayA.gateway.stop();

    const gatewayB = await launchGateway({
      SNAPSHOT_UPDATE_THRESHOLD: '1000',
      SNAPSHOT_IDLE_MS: '60000',
    });
    const bob = await connect(documentWsUrl(gatewayB, doc.id, token));
    await bob.waitForText(fullText);
    expect(bob.getText()).toBe(fullText);
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 6,
      compactedSeq: 5,
    });
    // Loading does not create duplicate snapshots.
    expect(await listSnapshotRows(harness, doc.id)).toHaveLength(1);
    await bob.edit((ydoc) => {
      const text = ydoc.getText(TEXT_KEY);
      text.insert(text.length, 'seven\n');
    });
    await waitFor(async () => {
      const counters = await getDocumentCounters(harness, doc.id);
      return counters.updateSeq === 7 ? counters : null;
    }, 'post-reload edit appended as seq 7');
    const afterReload = await listDocumentUpdates(harness, doc.id);
    expect(afterReload.map((row) => Number(row.seq))).toEqual([6, 7]);
  });

  it('compacts and evicts an idle room after SNAPSHOT_IDLE_MS once its last client disconnects', async () => {
    const owner = await createUser(harness);
    const doc = await createDocument(harness, owner.id);
    const token = await signTestToken(owner.id);

    const gateway = await launchGateway({
      SNAPSHOT_IDLE_MS: '300',
      SNAPSHOT_UPDATE_THRESHOLD: '1000',
    });
    const alice = await connect(documentWsUrl(gateway, doc.id, token));

    alice.edit((ydoc) => {
      ydoc.getText(TEXT_KEY).insert(0, 'idle content');
    });
    await waitFor(async () => {
      const counters = await getDocumentCounters(harness, doc.id);
      return counters.updateSeq === 1 ? counters : null;
    }, 'idle test edit persisted');
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 1,
      compactedSeq: 0,
    });
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(1);

    // Leaving the room empty lets the idle timer fire: compact, then evict.
    await alice.dispose();

    const snapshots = await waitFor(async () => {
      const rows = await listSnapshotRows(harness, doc.id);
      return rows.length === 1 ? rows : null;
    }, 'idle compaction snapshot');
    const snapshot = first(snapshots);
    expect(snapshot.version).toBe(1);
    expect(snapshot.epoch).toBe(0);
    expect(snapshot.update_count).toBe(1);

    await waitFor(
      () => (gateway.gateway.roomManager.getRoom(doc.id) === undefined ? true : null),
      'idle room eviction',
    );
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 1,
      compactedSeq: 1,
    });
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(0);

    // A later connection reloads the compacted snapshot into a fresh room.
    const bob = await connect(documentWsUrl(gateway, doc.id, token));
    await bob.waitForText('idle content');
    const room = await waitFor(
      () => gateway.gateway.roomManager.getRoom(doc.id),
      'room reloaded from the idle snapshot',
    );
    expect(room.epoch).toBe(0);
    expect(room.persistence.lastCompactedSeq).toBe(1);
    expect(await listSnapshotRows(harness, doc.id)).toHaveLength(1);
  });
});

describe('snapshot restore control plane', () => {
  it('closes stale rooms with 4010 document_restored, serves restored content, and fences old-epoch appends', async () => {
    const owner = await createUser(harness, { displayName: 'Owner' });
    const editor = await createUser(harness, { displayName: 'Editor' });
    const doc = await createDocument(harness, owner.id);
    await grantRole(harness, {
      docId: doc.id,
      userId: editor.id,
      role: 'editor',
      grantedBy: owner.id,
    });

    const gateway = await launchGateway();
    const ownerToken = await signTestToken(owner.id);
    const editorToken = await signTestToken(editor.id);

    const alice = await connect(documentWsUrl(gateway, doc.id, ownerToken));
    alice.edit((ydoc) => {
      ydoc.getText(TEXT_KEY).insert(0, 'version-one');
    });

    // Capture "version-one" as snapshot v1, exactly like compaction would.
    const room = await waitFor(
      () => gateway.gateway.roomManager.getRoom(doc.id),
      'room for document',
    );
    await waitFor(
      () => (room.persistence.contiguousSeq === 1 ? true : null),
      'first edit applied locally',
    );
    const firstCompaction = await room.persistence.compact();
    expect(firstCompaction).toEqual({ status: 'compacted', compactedSeq: 1, version: 1 });
    const v1Rows = await listSnapshotRows(harness, doc.id);
    expect(v1Rows).toHaveLength(1);
    const v1 = first(v1Rows);
    expect(v1.version).toBe(1);
    expect(v1.epoch).toBe(0);

    // Further edits after v1 live as deltas on top of the snapshot.
    alice.edit((ydoc) => {
      const text = ydoc.getText(TEXT_KEY);
      text.insert(text.length, ' + version-two');
    });
    await waitFor(
      () => (room.persistence.contiguousSeq === 2 ? true : null),
      'second edit applied locally',
    );
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 0,
      updateSeq: 2,
      compactedSeq: 1,
    });
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(1);

    // A second collaborator is connected so the gateway must evict two clients.
    const bob = await connect(documentWsUrl(gateway, doc.id, editorToken));
    await bob.waitForText('version-one + version-two');

    // Simulate POST /api/documents/:id/restore to v1: new snapshot v2 in epoch
    // 1, zeroed counters, every delta dropped; then publish the control event.
    const restore = await simulateRestore(harness, {
      docId: doc.id,
      version: 1,
      userId: owner.id,
    });
    expect(restore.newVersion).toBe(2);
    expect(restore.newEpoch).toBe(1);
    expect(restore.event).toEqual({
      type: 'document-restored',
      docId: doc.id,
      epoch: 1,
      snapshotVersion: 2,
      restoredFromVersion: 1,
      restoredBy: owner.id,
    });
    const snapshotsAfterRestore = await listSnapshotRows(harness, doc.id);
    expect(snapshotsAfterRestore).toHaveLength(2);
    expect(snapshotsAfterRestore[1]?.epoch).toBe(1);
    expect(snapshotsAfterRestore[1]?.restored_from).toBe(v1.id);
    await publishRestoreEvent(harness, doc.id, restore.event);

    // Connected clients on the stale room are closed with 4010 and the room is
    // removed from the gateway's registry.
    const aliceClose = await withTimeout(alice.closed, 5_000, 'alice restore close');
    const bobClose = await withTimeout(bob.closed, 5_000, 'bob restore close');
    expect(aliceClose).toEqual({
      code: WS_CLOSE.DOCUMENT_RESTORED,
      reason: WS_CLOSE_REASON.DOCUMENT_RESTORED,
    });
    expect(bobClose).toEqual({
      code: WS_CLOSE.DOCUMENT_RESTORED,
      reason: WS_CLOSE_REASON.DOCUMENT_RESTORED,
    });
    await waitFor(
      () => (gateway.gateway.roomManager.getRoom(doc.id) === undefined ? true : null),
      'stale room invalidation after restore',
    );

    // Epoch fence: an append tagged with the old epoch updates zero rows and
    // neither inserts a delta nor advances the counters.
    const staleSeq = await tryAppendDelta(
      harness,
      doc.id,
      0,
      Uint8Array.from([0x1f, 0x8b, 0x00, 0x00]),
    );
    expect(staleSeq).toBeNull();
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 1,
      updateSeq: 0,
      compactedSeq: 0,
    });
    expect(await listDocumentUpdates(harness, doc.id)).toHaveLength(0);

    // Reconnecting opens epoch 1 at snapshot v2: clients receive the restored
    // "version-one" content, not the discarded "version-two" edit.
    const carol = await connect(documentWsUrl(gateway, doc.id, ownerToken));
    await carol.waitForText('version-one');
    expect(carol.getText()).toBe('version-one');
    const restoredRoom = await waitFor(
      () => gateway.gateway.roomManager.getRoom(doc.id),
      'fresh room at restored epoch',
    );
    expect(restoredRoom.epoch).toBe(1);

    // New edits append cleanly in the new epoch starting at seq 1.
    carol.edit((ydoc) => {
      const text = ydoc.getText(TEXT_KEY);
      text.insert(text.length, ' + after-restore');
    });
    await waitFor(
      () => (restoredRoom.persistence.contiguousSeq === 1 ? true : null),
      'post-restore edit applied',
    );
    await waitFor(async () => {
      const counters = await getDocumentCounters(harness, doc.id);
      return counters.updateSeq === 1 ? counters : null;
    }, 'post-restore edit persisted in epoch 1');
    const epoch1Deltas = await listDocumentUpdates(harness, doc.id);
    expect(epoch1Deltas).toHaveLength(1);
    const epoch1Delta = first(epoch1Deltas);
    expect(epoch1Delta.epoch).toBe(1);
    expect(Number(epoch1Delta.seq)).toBe(1);
    expect(await getDocumentCounters(harness, doc.id)).toEqual({
      epoch: 1,
      updateSeq: 1,
      compactedSeq: 0,
    });
  });
});
