import { Router, type Request } from 'express';
import type { Pool } from 'pg';
import type { SnapshotStore } from '@collab/backend-core';
import {
  canManage,
  canWrite,
  createDocumentSchema,
  documentIdSchema,
  grantPermissionSchema,
  restoreSnapshotSchema,
  updateDocumentSchema,
  userIdSchema,
  type DocumentListResponse,
  type DocumentResponse,
  type PermissionListResponse,
  type PermissionResponse,
  type RestoreSnapshotResponse,
} from '@collab/shared';
import { HttpError } from '../errors';
import { requireAuth, requireAuthContext } from '../middleware/auth';
import type { TokenService } from '../security/jwt';
import {
  createDocument,
  deleteDocument,
  getDocumentAccess,
  grantPermission,
  listDocumentsForUser,
  listPermissions,
  renameDocument,
  revokePermission,
  toDocumentSummary,
  type DocumentAccess,
} from '../services/documents';
import { restoreSnapshot, type ControlPublisher } from '../services/restore';
import { parseOrThrow } from '../validation';

export interface DocumentsRouterDeps {
  pool: Pool;
  tokens: TokenService;
  snapshotStore: SnapshotStore;
  controlPublisher: ControlPublisher;
}

async function requireDocumentAccess(pool: Pool, req: Request): Promise<DocumentAccess> {
  const auth = requireAuthContext(req);
  const docId = parseOrThrow(documentIdSchema, req.params.id, 'Invalid document id');
  const access = await getDocumentAccess(pool, docId, auth.userId);
  if (!access) {
    // Nonexistent documents and documents without membership look identical,
    // so document ids cannot be probed.
    throw new HttpError(404, 'document_not_found', 'Document not found');
  }
  return access;
}

export function createDocumentsRouter({
  pool,
  tokens,
  snapshotStore,
  controlPublisher,
}: DocumentsRouterDeps): Router {
  const router = Router();
  router.use(requireAuth(tokens));

  router.get('/', async (req, res) => {
    const auth = requireAuthContext(req);
    const documents = await listDocumentsForUser(pool, auth.userId);
    const body: DocumentListResponse = { documents };
    res.status(200).json(body);
  });

  router.post('/', async (req, res) => {
    const auth = requireAuthContext(req);
    const input = parseOrThrow(createDocumentSchema, req.body);
    const document = await createDocument(pool, auth.userId, input.title);
    const body: DocumentResponse = { document };
    res.status(201).json(body);
  });

  router.get('/:id', async (req, res) => {
    const { document, role } = await requireDocumentAccess(pool, req);
    const body: DocumentResponse = { document: toDocumentSummary(document, role) };
    res.status(200).json(body);
  });

  router.patch('/:id', async (req, res) => {
    const { document, role } = await requireDocumentAccess(pool, req);
    if (!canWrite(role)) {
      throw new HttpError(403, 'forbidden', 'Viewers cannot edit this document');
    }
    const input = parseOrThrow(updateDocumentSchema, req.body);
    const updated = await renameDocument(pool, document.id, input.title, role);
    const body: DocumentResponse = { document: updated };
    res.status(200).json(body);
  });

  router.delete('/:id', async (req, res) => {
    const { document, role } = await requireDocumentAccess(pool, req);
    if (!canManage(role)) {
      throw new HttpError(403, 'forbidden', 'Only the document owner can delete it');
    }
    await deleteDocument(pool, document.id);
    res.status(204).end();
  });

  router.get('/:id/permissions', async (req, res) => {
    const { document } = await requireDocumentAccess(pool, req);
    const permissions = await listPermissions(pool, document.id);
    const body: PermissionListResponse = { permissions };
    res.status(200).json(body);
  });

  router.post('/:id/permissions', async (req, res) => {
    const auth = requireAuthContext(req);
    const { document, role } = await requireDocumentAccess(pool, req);
    if (!canManage(role)) {
      throw new HttpError(403, 'forbidden', 'Only the document owner can manage sharing');
    }
    const input = parseOrThrow(grantPermissionSchema, req.body);
    const permission = await grantPermission(pool, {
      docId: document.id,
      targetEmail: input.email,
      role: input.role,
      grantedBy: auth.userId,
    });
    const body: PermissionResponse = { permission };
    res.status(200).json(body);
  });

  router.delete('/:id/permissions/:userId', async (req, res) => {
    const { document, role } = await requireDocumentAccess(pool, req);
    if (!canManage(role)) {
      throw new HttpError(403, 'forbidden', 'Only the document owner can manage sharing');
    }
    const targetUserId = parseOrThrow(userIdSchema, req.params.userId, 'Invalid user id');
    await revokePermission(pool, document.id, targetUserId);
    res.status(204).end();
  });

  router.post('/:id/restore', async (req, res) => {
    const auth = requireAuthContext(req);
    const docId = parseOrThrow(documentIdSchema, req.params.id, 'Invalid document id');
    const input = parseOrThrow(restoreSnapshotSchema, req.body);
    const snapshot = await restoreSnapshot(pool, snapshotStore, controlPublisher, {
      docId,
      version: input.version,
      userId: auth.userId,
    });
    const body: RestoreSnapshotResponse = { snapshot };
    res.status(200).json(body);
  });

  return router;
}
