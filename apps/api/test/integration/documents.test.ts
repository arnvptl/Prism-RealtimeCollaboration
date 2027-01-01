import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  auth,
  createDocument,
  registerUser,
  setupHarness,
  shareDocument,
  type TestHarness,
  type TestUser,
} from './helpers';

let harness: TestHarness;
let owner: TestUser;
let editor: TestUser;
let viewer: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  harness = await setupHarness();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  await harness.reset();
  owner = await registerUser(harness, { displayName: 'Owner' });
  editor = await registerUser(harness, { displayName: 'Editor' });
  viewer = await registerUser(harness, { displayName: 'Viewer' });
  outsider = await registerUser(harness, { displayName: 'Outsider' });
});

async function createSharedDocument(): Promise<string> {
  const doc = await createDocument(harness, owner.token, 'Shared document');
  await shareDocument(harness, owner.token, doc.id, editor.email, 'editor');
  await shareDocument(harness, owner.token, doc.id, viewer.email, 'viewer');
  return doc.id;
}

describe('authentication requirement', () => {
  it('rejects every document endpoint without a bearer token', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    const requests = [
      request(harness.app).get('/api/documents'),
      request(harness.app).post('/api/documents').send({ title: 'x' }),
      request(harness.app).get(`/api/documents/${id}`),
      request(harness.app).patch(`/api/documents/${id}`).send({ title: 'x' }),
      request(harness.app).delete(`/api/documents/${id}`),
      request(harness.app).get(`/api/documents/${id}/permissions`),
      request(harness.app).post(`/api/documents/${id}/permissions`).send({ email: 'a@b.co', role: 'viewer' }),
      request(harness.app).delete(`/api/documents/${id}/permissions/${id}`),
      request(harness.app).get(`/api/documents/${id}/snapshots`),
      request(harness.app).get(`/api/documents/${id}/snapshots/1`),
      request(harness.app).post(`/api/documents/${id}/restore`).send({ version: 1 }),
    ];
    for (const pending of requests) {
      const res = await pending.expect(401);
      expect(res.body.error.code).toBe('unauthorized');
    }
  });
});

describe('document CRUD', () => {
  it('creates a document and atomically makes the creator its owner', async () => {
    const res = await request(harness.app)
      .post('/api/documents')
      .set(auth(owner.token))
      .send({ title: '  Quarterly plan  ' })
      .expect(201);

    expect(res.body.document).toMatchObject({
      title: 'Quarterly plan',
      ownerId: owner.id,
      role: 'owner',
    });
    const docId = res.body.document.id as string;
    expect(docId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(res.body.document.createdAt)).not.toBeNaN();
    expect(Date.parse(res.body.document.updatedAt)).not.toBeNaN();

    const perms = await harness.pool.query<{ user_id: string; role: string; granted_by: string }>(
      'SELECT user_id, role, granted_by FROM document_permissions WHERE document_id = $1',
      [docId],
    );
    expect(perms.rows).toEqual([{ user_id: owner.id, role: 'owner', granted_by: owner.id }]);
  });

  it('rejects invalid titles on create', async () => {
    await request(harness.app).post('/api/documents').set(auth(owner.token)).send({}).expect(400);
    await request(harness.app)
      .post('/api/documents')
      .set(auth(owner.token))
      .send({ title: '   ' })
      .expect(400);
    await request(harness.app)
      .post('/api/documents')
      .set(auth(owner.token))
      .send({ title: 'x'.repeat(201) })
      .expect(400);
  });

  it('lists only documents the user is a member of, newest first', async () => {
    const first = await createSharedDocument();
    const second = await createDocument(harness, owner.token, 'Second doc');
    await createDocument(harness, outsider.token, 'Outsider private doc');

    const ownerList = await request(harness.app)
      .get('/api/documents')
      .set(auth(owner.token))
      .expect(200);
    expect(ownerList.body.documents).toHaveLength(2);
    expect(ownerList.body.documents.map((d: { id: string }) => d.id)).toEqual(
      expect.arrayContaining([first, second.id]),
    );
    expect(ownerList.body.documents[0].id).toBe(second.id);

    const editorList = await request(harness.app)
      .get('/api/documents')
      .set(auth(editor.token))
      .expect(200);
    expect(editorList.body.documents).toHaveLength(1);
    expect(editorList.body.documents[0]).toMatchObject({ id: first, role: 'editor' });

    const viewerList = await request(harness.app)
      .get('/api/documents')
      .set(auth(viewer.token))
      .expect(200);
    expect(viewerList.body.documents[0]).toMatchObject({ id: first, role: 'viewer' });

    const outsiderList = await request(harness.app)
      .get('/api/documents')
      .set(auth(outsider.token))
      .expect(200);
    expect(outsiderList.body.documents).toHaveLength(1);
    expect(outsiderList.body.documents[0].title).toBe('Outsider private doc');
  });

  it('returns a document with the caller role to members and 404 to everyone else', async () => {
    const id = await createSharedDocument();

    const asOwner = await request(harness.app).get(`/api/documents/${id}`).set(auth(owner.token)).expect(200);
    expect(asOwner.body.document.role).toBe('owner');

    const asEditor = await request(harness.app).get(`/api/documents/${id}`).set(auth(editor.token)).expect(200);
    expect(asEditor.body.document.role).toBe('editor');

    const asViewer = await request(harness.app).get(`/api/documents/${id}`).set(auth(viewer.token)).expect(200);
    expect(asViewer.body.document.role).toBe('viewer');

    const asOutsider = await request(harness.app).get(`/api/documents/${id}`).set(auth(outsider.token)).expect(404);
    expect(asOutsider.body.error.code).toBe('document_not_found');

    const missing = await request(harness.app)
      .get('/api/documents/11111111-1111-4111-8111-111111111111')
      .set(auth(outsider.token))
      .expect(404);
    expect(missing.body.error.code).toBe('document_not_found');

    // Nonexistent and forbidden are indistinguishable to outsiders.
    const forbidden = await request(harness.app).get(`/api/documents/${id}`).set(auth(outsider.token));
    expect(forbidden.body).toEqual(missing.body);
  });

  it('rejects malformed document ids with 400 validation_error', async () => {
    const res = await request(harness.app)
      .get('/api/documents/not-a-uuid')
      .set(auth(owner.token))
      .expect(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('allows owners and editors to rename but forbids viewers and outsiders', async () => {
    const id = await createSharedDocument();

    const byOwner = await request(harness.app)
      .patch(`/api/documents/${id}`)
      .set(auth(owner.token))
      .send({ title: 'Renamed by owner' })
      .expect(200);
    expect(byOwner.body.document).toMatchObject({ id, title: 'Renamed by owner', role: 'owner' });

    const byEditor = await request(harness.app)
      .patch(`/api/documents/${id}`)
      .set(auth(editor.token))
      .send({ title: 'Renamed by editor' })
      .expect(200);
    expect(byEditor.body.document).toMatchObject({ title: 'Renamed by editor', role: 'editor' });

    const byViewer = await request(harness.app)
      .patch(`/api/documents/${id}`)
      .set(auth(viewer.token))
      .send({ title: 'Viewer attempt' })
      .expect(403);
    expect(byViewer.body.error.code).toBe('forbidden');

    await request(harness.app)
      .patch(`/api/documents/${id}`)
      .set(auth(outsider.token))
      .send({ title: 'Outsider attempt' })
      .expect(404);

    await request(harness.app)
      .patch(`/api/documents/${id}`)
      .set(auth(owner.token))
      .send({ title: '   ' })
      .expect(400);

    const row = await harness.pool.query<{ title: string }>('SELECT title FROM documents WHERE id = $1', [id]);
    expect(row.rows[0]?.title).toBe('Renamed by editor');
  });

  it('lets only the owner delete a document and cascades related rows', async () => {
    const id = await createSharedDocument();
    await harness.pool.query(
      `INSERT INTO snapshots (document_id, version, epoch, s3_key, byte_size, update_count, content_sha256)
       VALUES ($1, 1, 0, $2, 10, 1, $3)`,
      [id, `documents/${id}/snapshots/v1.bin`, 'a'.repeat(64)],
    );

    await request(harness.app).delete(`/api/documents/${id}`).set(auth(editor.token)).expect(403);
    await request(harness.app).delete(`/api/documents/${id}`).set(auth(viewer.token)).expect(403);
    await request(harness.app).delete(`/api/documents/${id}`).set(auth(outsider.token)).expect(404);

    await request(harness.app).delete(`/api/documents/${id}`).set(auth(owner.token)).expect(204);

    const docs = await harness.pool.query('SELECT 1 FROM documents WHERE id = $1', [id]);
    expect(docs.rowCount).toBe(0);
    const perms = await harness.pool.query('SELECT 1 FROM document_permissions WHERE document_id = $1', [id]);
    expect(perms.rowCount).toBe(0);
    const snaps = await harness.pool.query('SELECT 1 FROM snapshots WHERE document_id = $1', [id]);
    expect(snaps.rowCount).toBe(0);

    // Deleting again is a 404 for the former owner too.
    await request(harness.app).delete(`/api/documents/${id}`).set(auth(owner.token)).expect(404);
  });
});

describe('sharing and permissions', () => {
  it('lets the owner grant, change, and list non-owner roles', async () => {
    const doc = await createDocument(harness, owner.token, 'Sharing doc');
    const newUser = await registerUser(harness, { displayName: 'New Person' });

    const granted = await request(harness.app)
      .post(`/api/documents/${doc.id}/permissions`)
      .set(auth(owner.token))
      .send({ email: newUser.email.toUpperCase(), role: 'viewer' })
      .expect(200);
    expect(granted.body.permission).toMatchObject({
      documentId: doc.id,
      userId: newUser.id,
      email: newUser.email,
      displayName: 'New Person',
      role: 'viewer',
      grantedBy: owner.id,
    });

    // Re-granting the same user returns 200 and updates the role.
    const changed = await request(harness.app)
      .post(`/api/documents/${doc.id}/permissions`)
      .set(auth(owner.token))
      .send({ email: newUser.email, role: 'editor' })
      .expect(200);
    expect(changed.body.permission.role).toBe('editor');

    // Idempotent upgrade: granting editor again is still 200.
    const same = await request(harness.app)
      .post(`/api/documents/${doc.id}/permissions`)
      .set(auth(owner.token))
      .send({ email: newUser.email, role: 'editor' })
      .expect(200);
    expect(same.body.permission.role).toBe('editor');

    const list = await request(harness.app)
      .get(`/api/documents/${doc.id}/permissions`)
      .set(auth(newUser.token))
      .expect(200);
    expect(list.body.permissions).toHaveLength(2);
    expect(list.body.permissions[0]).toMatchObject({ userId: owner.id, role: 'owner' });
    expect(list.body.permissions[1]).toMatchObject({ userId: newUser.id, role: 'editor' });
  });

  it('forbids editors and viewers from changing sharing and hides documents from outsiders', async () => {
    const id = await createSharedDocument();
    for (const [actor, expected] of [
      [editor, 403],
      [viewer, 403],
      [outsider, 404],
    ] as const) {
      const grant = await request(harness.app)
        .post(`/api/documents/${id}/permissions`)
        .set(auth(actor.token))
        .send({ email: outsider.email, role: 'viewer' })
        .expect(expected);
      expect(grant.body.error.code).toBe(expected === 403 ? 'forbidden' : 'document_not_found');

      await request(harness.app)
        .delete(`/api/documents/${id}/permissions/${viewer.id}`)
        .set(auth(actor.token))
        .expect(expected);
    }
    // Nobody was able to modify the permission table.
    const count = await harness.pool.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM document_permissions WHERE document_id = $1',
      [id],
    );
    expect(count.rows[0]?.count).toBe(3);
  });

  it('rejects granting to yourself (owner), unknown emails, owner role, and bad payloads', async () => {
    const doc = await createDocument(harness, owner.token, 'Owner protection');

    const self = await request(harness.app)
      .post(`/api/documents/${doc.id}/permissions`)
      .set(auth(owner.token))
      .send({ email: owner.email, role: 'viewer' })
      .expect(409);
    expect(self.body.error.code).toBe('cannot_change_owner');

    const unknown = await request(harness.app)
      .post(`/api/documents/${doc.id}/permissions`)
      .set(auth(owner.token))
      .send({ email: 'ghost@example.com', role: 'viewer' })
      .expect(404);
    expect(unknown.body.error.code).toBe('user_not_found');

    const escalate = await request(harness.app)
      .post(`/api/documents/${doc.id}/permissions`)
      .set(auth(owner.token))
      .send({ email: editor.email, role: 'owner' })
      .expect(400);
    expect(escalate.body.error.code).toBe('validation_error');

    await request(harness.app)
      .post(`/api/documents/${doc.id}/permissions`)
      .set(auth(owner.token))
      .send({ email: 'not-an-email', role: 'viewer' })
      .expect(400);

    // The owner's role survived every attempt.
    const row = await harness.pool.query<{ role: string }>(
      'SELECT role FROM document_permissions WHERE document_id = $1 AND user_id = $2',
      [doc.id, owner.id],
    );
    expect(row.rows[0]?.role).toBe('owner');
  });

  it('revokes non-owner access and immediately removes document visibility', async () => {
    const id = await createSharedDocument();

    await request(harness.app)
      .delete(`/api/documents/${id}/permissions/${editor.id}`)
      .set(auth(owner.token))
      .expect(204);

    await request(harness.app).get(`/api/documents/${id}`).set(auth(editor.token)).expect(404);
    const list = await request(harness.app).get('/api/documents').set(auth(editor.token)).expect(200);
    expect(list.body.documents).toHaveLength(0);

    // Owner row can never be removed.
    const removeOwner = await request(harness.app)
      .delete(`/api/documents/${id}/permissions/${owner.id}`)
      .set(auth(owner.token))
      .expect(409);
    expect(removeOwner.body.error.code).toBe('cannot_remove_owner');

    // Removing a user with no permission row is 404, malformed id is 400.
    await request(harness.app)
      .delete(`/api/documents/${id}/permissions/${outsider.id}`)
      .set(auth(owner.token))
      .expect(404);
    const badId = await request(harness.app)
      .delete(`/api/documents/${id}/permissions/not-a-uuid`)
      .set(auth(owner.token))
      .expect(400);
    expect(badId.body.error.code).toBe('validation_error');
  });
});
