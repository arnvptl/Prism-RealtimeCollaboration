import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { APPEND_DELTA_SQL, snapshotS3Key } from '@collab/backend-core';
import {
  auth,
  createDocument,
  getDocumentRow,
  listSnapshotsRows,
  putSnapshot,
  registerUser,
  setupHarness,
  shareDocument,
  sha256Hex,
  type TestHarness,
  type TestUser,
} from './helpers';

let harness: TestHarness;
let owner: TestUser;
let editor: TestUser;
let viewer: TestUser;
let outsider: TestUser;

const V1_BYTES = Buffer.from('yjs-state-v1:Hello world');
const V2_BYTES = Buffer.from('yjs-state-v2:Hello brave new world, with more content');
const V3_BYTES = Buffer.from('yjs-state-v3:Hello brave new world, with more content and more edits');

let docId: string;
let snapshotIds: Record<number, string>;

beforeAll(async () => {
  harness = await setupHarness();
});

afterAll(async () => {
  await harness.close();
});

async function seedThreeSnapshots(): Promise<void> {
  const doc = await createDocument(harness, owner.token, 'History document');
  docId = doc.id;
  await shareDocument(harness, owner.token, docId, editor.email, 'editor');
  await shareDocument(harness, owner.token, docId, viewer.email, 'viewer');

  snapshotIds = {};
  snapshotIds[1] = (
    await putSnapshot(harness, {
      docId,
      version: 1,
      bytes: V1_BYTES,
      epoch: 0,
      updateCount: 12,
      createdBy: null,
    })
  ).id;
  snapshotIds[2] = (
    await putSnapshot(harness, {
      docId,
      version: 2,
      bytes: V2_BYTES,
      epoch: 0,
      updateCount: 1000,
      createdBy: null,
    })
  ).id;
  snapshotIds[3] = (
    await putSnapshot(harness, {
      docId,
      version: 3,
      bytes: V3_BYTES,
      epoch: 0,
      updateCount: 7,
      createdBy: null,
    })
  ).id;

  // Simulate a compacted delta log up to seq 5 with three uncompacted deltas after.
  await harness.pool.query('UPDATE documents SET update_seq = 8, compacted_seq = 5 WHERE id = $1', [
    docId,
  ]);
  for (const seq of [6, 7, 8]) {
    await harness.pool.query(
      'INSERT INTO document_updates (document_id, epoch, seq, update_data) VALUES ($1, 0, $2, $3)',
      [docId, seq, Buffer.from(`delta-${seq}`)],
    );
  }
}

beforeEach(async () => {
  await harness.reset();
  owner = await registerUser(harness, { displayName: 'Owner' });
  editor = await registerUser(harness, { displayName: 'Editor' });
  viewer = await registerUser(harness, { displayName: 'Viewer' });
  outsider = await registerUser(harness, { displayName: 'Outsider' });
  await seedThreeSnapshots();
});

describe('snapshot inspection API', () => {
  it('lists snapshots newest first for every member role (owner, editor, viewer)', async () => {
    for (const member of [owner, editor, viewer]) {
      const res = await request(harness.app)
        .get(`/api/documents/${docId}/snapshots`)
        .set(auth(member.token))
        .expect(200);
      expect(res.body.snapshots).toHaveLength(3);
      expect(res.body.snapshots.map((s: { version: number }) => s.version)).toEqual([3, 2, 1]);

      const newest = res.body.snapshots[0];
      expect(newest).toMatchObject({
        id: snapshotIds[3],
        documentId: docId,
        version: 3,
        epoch: 0,
        s3Key: `documents/${docId}/snapshots/v3.bin`,
        byteSize: V3_BYTES.byteLength,
        updateCount: 7,
        contentSha256: sha256Hex(V3_BYTES),
        createdBy: null,
        restoredFrom: null,
      });
      expect(Date.parse(newest.createdAt)).not.toBeNaN();
      // Raw state vectors / object bytes are never exposed through metadata endpoints.
      expect(newest.stateVector).toBeUndefined();
    }
  });

  it('returns an empty list for a document without snapshots', async () => {
    const fresh = await createDocument(harness, owner.token, 'No snapshots yet');
    const res = await request(harness.app)
      .get(`/api/documents/${fresh.id}/snapshots`)
      .set(auth(owner.token))
      .expect(200);
    expect(res.body).toEqual({ snapshots: [] });
  });

  it('returns a single snapshot by version or 404 snapshot_not_found', async () => {
    const res = await request(harness.app)
      .get(`/api/documents/${docId}/snapshots/2`)
      .set(auth(viewer.token))
      .expect(200);
    expect(res.body.snapshot).toMatchObject({
      id: snapshotIds[2],
      version: 2,
      updateCount: 1000,
      contentSha256: sha256Hex(V2_BYTES),
      byteSize: V2_BYTES.byteLength,
    });

    const missing = await request(harness.app)
      .get(`/api/documents/${docId}/snapshots/99`)
      .set(auth(owner.token))
      .expect(404);
    expect(missing.body.error.code).toBe('snapshot_not_found');
  });

  it('validates version params and hides snapshots from non-members', async () => {
    for (const bad of ['0', '-1', '1.5', 'abc']) {
      const res = await request(harness.app)
        .get(`/api/documents/${docId}/snapshots/${bad}`)
        .set(auth(owner.token))
        .expect(400);
      expect(res.body.error.code).toBe('validation_error');
    }

    const listForOutsider = await request(harness.app)
      .get(`/api/documents/${docId}/snapshots`)
      .set(auth(outsider.token))
      .expect(404);
    expect(listForOutsider.body.error.code).toBe('document_not_found');

    const oneForOutsider = await request(harness.app)
      .get(`/api/documents/${docId}/snapshots/1`)
      .set(auth(outsider.token))
      .expect(404);
    expect(oneForOutsider.body.error.code).toBe('document_not_found');

    await request(harness.app)
      .get('/api/documents/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/snapshots')
      .set(auth(outsider.token))
      .expect(404);
  });
});

describe('POST /api/documents/:id/restore', () => {
  it('restores a historical snapshot into a new epoch, clears deltas, and publishes a control event', async () => {
    const res = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(editor.token))
      .send({ version: 1 })
      .expect(200);

    // Response: metadata of the newly created snapshot.
    expect(res.body.snapshot).toMatchObject({
      documentId: docId,
      version: 4,
      epoch: 1,
      s3Key: `documents/${docId}/snapshots/v4.bin`,
      byteSize: V1_BYTES.byteLength,
      updateCount: 0,
      contentSha256: sha256Hex(V1_BYTES),
      createdBy: editor.id,
      restoredFrom: snapshotIds[1],
    });

    // Restored bytes were written to a brand new object under the new version.
    const stored = await harness.snapshotStore.get(snapshotS3Key(docId, 4));
    expect(Buffer.from(stored).equals(V1_BYTES)).toBe(true);
    // The original snapshot object is untouched.
    const original = await harness.snapshotStore.get(snapshotS3Key(docId, 1));
    expect(Buffer.from(original).equals(V1_BYTES)).toBe(true);

    // Epoch rotation + counter reset + delta log purge.
    const docRow = await getDocumentRow(harness, docId);
    expect(docRow.epoch).toBe(1);
    expect(Number(docRow.update_seq)).toBe(0);
    expect(Number(docRow.compacted_seq)).toBe(0);
    const deltas = await harness.pool.query('SELECT 1 FROM document_updates WHERE document_id = $1', [
      docId,
    ]);
    expect(deltas.rowCount).toBe(0);

    // Full history is preserved, newest first.
    const rows = await listSnapshotsRows(harness, docId);
    expect(rows.map((row) => row.version)).toEqual([1, 2, 3, 4]);
    expect(rows[3]).toMatchObject({ version: 4, epoch: 1, restored_from: snapshotIds[1] });

    // Control plane notification for the gateways.
    expect(harness.events).toEqual([
      {
        type: 'document-restored',
        docId,
        epoch: 1,
        snapshotVersion: 4,
        restoredFromVersion: 1,
        restoredBy: editor.id,
      },
    ]);

    // Gateway writes carrying the old epoch are now fenced out.
    const staleAppend = await harness.pool.query(APPEND_DELTA_SQL, [
      docId,
      0,
      Buffer.from('stale-update'),
    ]);
    expect(staleAppend.rowCount).toBe(0);
    const freshAppend = await harness.pool.query(APPEND_DELTA_SQL, [
      docId,
      1,
      Buffer.from('fresh-update'),
    ]);
    expect(freshAppend.rows[0]?.seq).toBe(1);
  });

  it('supports chained restores: each restore rotates the epoch and allocates the next version', async () => {
    const first = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(owner.token))
      .send({ version: 2 })
      .expect(200);
    expect(first.body.snapshot).toMatchObject({ version: 4, epoch: 1, restoredFrom: snapshotIds[2] });

    const second = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(owner.token))
      .send({ version: 3 })
      .expect(200);
    expect(second.body.snapshot).toMatchObject({ version: 5, epoch: 2, restoredFrom: snapshotIds[3] });
    const stored = await harness.snapshotStore.get(snapshotS3Key(docId, 5));
    expect(Buffer.from(stored).equals(V3_BYTES)).toBe(true);

    const docRow = await getDocumentRow(harness, docId);
    expect(docRow.epoch).toBe(2);

    expect(harness.events).toHaveLength(2);
    expect(harness.events[0]).toMatchObject({ epoch: 1, snapshotVersion: 4, restoredFromVersion: 2 });
    expect(harness.events[1]).toMatchObject({ epoch: 2, snapshotVersion: 5, restoredFromVersion: 3 });

    // Restoring a snapshot that was itself produced by a restore works too.
    const third = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(editor.token))
      .send({ version: 4 })
      .expect(200);
    expect(third.body.snapshot).toMatchObject({ version: 6, epoch: 3, restoredFrom: expect.any(String) });
    const thirdBytes = await harness.snapshotStore.get(snapshotS3Key(docId, 6));
    expect(Buffer.from(thirdBytes).equals(V2_BYTES)).toBe(true);
  });

  it('enforces authorization: viewers 403, outsiders 404, invalid body 400', async () => {
    const byViewer = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(viewer.token))
      .send({ version: 1 })
      .expect(403);
    expect(byViewer.body.error.code).toBe('forbidden');

    const byOutsider = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(outsider.token))
      .send({ version: 1 })
      .expect(404);
    expect(byOutsider.body.error.code).toBe('document_not_found');

    for (const body of [{ version: 0 }, { version: -1 }, { version: 1.5 }, { version: '1' }, {}]) {
      const res = await request(harness.app)
        .post(`/api/documents/${docId}/restore`)
        .set(auth(owner.token))
        .send(body)
        .expect(400);
      expect(res.body.error.code).toBe('validation_error');
    }

    const unknownVersion = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(owner.token))
      .send({ version: 42 })
      .expect(404);
    expect(unknownVersion.body.error.code).toBe('snapshot_not_found');

    // None of the rejected requests changed anything.
    expect(harness.events).toHaveLength(0);
    expect((await getDocumentRow(harness, docId)).epoch).toBe(0);
    expect((await listSnapshotsRows(harness, docId)).map((row) => row.version)).toEqual([1, 2, 3]);
  });

  it('fails with 502 snapshot_unavailable when object storage is missing the snapshot, leaving the DB untouched', async () => {
    await harness.snapshotStore.delete(snapshotS3Key(docId, 1));

    const res = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(owner.token))
      .send({ version: 1 })
      .expect(502);
    expect(res.body.error.code).toBe('snapshot_unavailable');

    expect(harness.events).toHaveLength(0);
    const docRow = await getDocumentRow(harness, docId);
    expect(docRow.epoch).toBe(0);
    expect(Number(docRow.update_seq)).toBe(8);
    expect(Number(docRow.compacted_seq)).toBe(5);
    expect((await listSnapshotsRows(harness, docId)).map((row) => row.version)).toEqual([1, 2, 3]);
    const deltas = await harness.pool.query('SELECT COUNT(*)::int AS count FROM document_updates');
    expect(deltas.rows[0]?.count).toBe(3);
  });

  it('fails with 502 snapshot_unavailable when stored bytes do not match the recorded checksum', async () => {
    await harness.snapshotStore.put(snapshotS3Key(docId, 2), Buffer.from('tampered bytes'));

    const res = await request(harness.app)
      .post(`/api/documents/${docId}/restore`)
      .set(auth(owner.token))
      .send({ version: 2 })
      .expect(502);
    expect(res.body.error.code).toBe('snapshot_unavailable');

    expect(harness.events).toHaveLength(0);
    expect((await getDocumentRow(harness, docId)).epoch).toBe(0);
    expect((await listSnapshotsRows(harness, docId)).map((row) => row.version)).toEqual([1, 2, 3]);
  });
});
