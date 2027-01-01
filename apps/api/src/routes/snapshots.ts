import { Router, type Request } from 'express';
import type { Pool } from 'pg';
import {
  documentIdSchema,
  snapshotVersionSchema,
  type SnapshotListResponse,
  type SnapshotResponse,
} from '@collab/shared';
import { HttpError } from '../errors';
import { requireAuth, requireAuthContext } from '../middleware/auth';
import type { TokenService } from '../security/jwt';
import {
  getDocumentAccess,
  getSnapshotMeta,
  listSnapshots,
} from '../services/documents';
import { parseOrThrow } from '../validation';

export interface SnapshotsRouterDeps {
  pool: Pool;
  tokens: TokenService;
}

/** Members of any role (owner, editor, viewer) may inspect snapshot metadata. */
async function requireMemberDocumentId(pool: Pool, req: Request): Promise<string> {
  const auth = requireAuthContext(req);
  const docId = parseOrThrow(documentIdSchema, req.params.id, 'Invalid document id');
  const access = await getDocumentAccess(pool, docId, auth.userId);
  if (!access) {
    throw new HttpError(404, 'document_not_found', 'Document not found');
  }
  return docId;
}

export function createSnapshotsRouter({ pool, tokens }: SnapshotsRouterDeps): Router {
  const router = Router();
  router.use(requireAuth(tokens));

  router.get('/:id/snapshots', async (req, res) => {
    const docId = await requireMemberDocumentId(pool, req);
    const snapshots = await listSnapshots(pool, docId);
    const body: SnapshotListResponse = { snapshots };
    res.status(200).json(body);
  });

  router.get('/:id/snapshots/:version', async (req, res) => {
    const docId = await requireMemberDocumentId(pool, req);
    const version = parseOrThrow(
      snapshotVersionSchema,
      req.params.version,
      'Invalid snapshot version',
    );
    const snapshot = await getSnapshotMeta(pool, docId, version);
    if (!snapshot) {
      throw new HttpError(404, 'snapshot_not_found', `Snapshot v${version} not found`);
    }
    const body: SnapshotResponse = { snapshot };
    res.status(200).json(body);
  });

  return router;
}
