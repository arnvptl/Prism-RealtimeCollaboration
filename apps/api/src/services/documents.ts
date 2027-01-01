import type { Pool } from 'pg';
import type {
  DocumentSummary,
  GrantableRole,
  PermissionEntry,
  Role,
  SnapshotMeta,
} from '@collab/shared';
import { HttpError } from '../errors';
import { findUserByEmail } from './users';

export interface DocumentRow {
  id: string;
  title: string;
  owner_id: string;
  epoch: number;
  update_seq: number;
  compacted_seq: number;
  created_at: Date;
  updated_at: Date;
}

export interface DocumentAccess {
  document: DocumentRow;
  role: Role;
}

export interface PermissionRow {
  document_id: string;
  user_id: string;
  email: string;
  display_name: string;
  role: Role;
  granted_by: string | null;
  created_at: Date;
}

export interface SnapshotRow {
  id: string;
  document_id: string;
  version: number;
  epoch: number;
  s3_key: string;
  byte_size: number;
  update_count: number;
  state_vector: Buffer | null;
  content_sha256: string;
  created_by: string | null;
  restored_from: string | null;
  created_at: Date;
}

export const DOCUMENT_COLUMNS =
  'id, title, owner_id, epoch, update_seq, compacted_seq, created_at, updated_at';

export const SNAPSHOT_COLUMNS =
  'id, document_id, version, epoch, s3_key, byte_size, update_count, state_vector, content_sha256, created_by, restored_from, created_at';

export function toDocumentSummary(row: DocumentRow, role: Role): DocumentSummary {
  return {
    id: row.id,
    title: row.title,
    ownerId: row.owner_id,
    role,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toPermissionEntry(row: PermissionRow): PermissionEntry {
  return {
    documentId: row.document_id,
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    grantedBy: row.granted_by,
    createdAt: row.created_at.toISOString(),
  };
}

export function toSnapshotMeta(row: SnapshotRow): SnapshotMeta {
  return {
    id: row.id,
    documentId: row.document_id,
    version: row.version,
    epoch: row.epoch,
    s3Key: row.s3_key,
    byteSize: row.byte_size,
    updateCount: row.update_count,
    contentSha256: row.content_sha256,
    createdBy: row.created_by,
    restoredFrom: row.restored_from,
    createdAt: row.created_at.toISOString(),
  };
}

/** Membership lookup: returns the document plus the user's role, or null. */
export async function getDocumentAccess(
  pool: Pool,
  docId: string,
  userId: string,
): Promise<DocumentAccess | null> {
  const result = await pool.query<DocumentRow & { role: Role }>(
    `SELECT d.id, d.title, d.owner_id, d.epoch, d.update_seq, d.compacted_seq,
            d.created_at, d.updated_at, p.role
       FROM documents d
       JOIN document_permissions p ON p.document_id = d.id AND p.user_id = $2
      WHERE d.id = $1`,
    [docId, userId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const { role, ...document } = row;
  return { document, role };
}

export async function listDocumentsForUser(pool: Pool, userId: string): Promise<DocumentSummary[]> {
  const result = await pool.query<DocumentRow & { role: Role }>(
    `SELECT d.id, d.title, d.owner_id, d.epoch, d.update_seq, d.compacted_seq,
            d.created_at, d.updated_at, p.role
       FROM documents d
       JOIN document_permissions p ON p.document_id = d.id
      WHERE p.user_id = $1
      ORDER BY d.updated_at DESC, d.id ASC`,
    [userId],
  );
  return result.rows.map((row) => toDocumentSummary(row, row.role));
}

export async function createDocument(
  pool: Pool,
  ownerId: string,
  title: string,
): Promise<DocumentSummary> {
  // The AFTER INSERT trigger creates the owner's permission row atomically.
  const result = await pool.query<DocumentRow>(
    `INSERT INTO documents (title, owner_id)
     VALUES ($1, $2)
     RETURNING ${DOCUMENT_COLUMNS}`,
    [title, ownerId],
  );
  const row = result.rows[0];
  if (!row) throw new Error('INSERT INTO documents returned no row');
  return toDocumentSummary(row, 'owner');
}

export async function renameDocument(
  pool: Pool,
  docId: string,
  title: string,
  role: Role,
): Promise<DocumentSummary> {
  const result = await pool.query<DocumentRow>(
    `UPDATE documents SET title = $2 WHERE id = $1 RETURNING ${DOCUMENT_COLUMNS}`,
    [docId, title],
  );
  const row = result.rows[0];
  if (!row) throw new HttpError(404, 'document_not_found', 'Document not found');
  return toDocumentSummary(row, role);
}

export async function deleteDocument(pool: Pool, docId: string): Promise<boolean> {
  const result = await pool.query('DELETE FROM documents WHERE id = $1', [docId]);
  return (result.rowCount ?? 0) > 0;
}

const PERMISSION_SELECT = `
  SELECT p.document_id, p.user_id, u.email, u.display_name, p.role, p.granted_by, p.created_at
    FROM document_permissions p
    JOIN users u ON u.id = p.user_id
`;

export async function listPermissions(pool: Pool, docId: string): Promise<PermissionEntry[]> {
  const result = await pool.query<PermissionRow>(
    `${PERMISSION_SELECT}
      WHERE p.document_id = $1
      ORDER BY CASE WHEN p.role = 'owner' THEN 0 ELSE 1 END, p.created_at ASC, u.email ASC`,
    [docId],
  );
  return result.rows.map(toPermissionEntry);
}

export async function getPermissionEntry(
  pool: Pool,
  docId: string,
  userId: string,
): Promise<PermissionEntry | null> {
  const result = await pool.query<PermissionRow>(
    `${PERMISSION_SELECT} WHERE p.document_id = $1 AND p.user_id = $2`,
    [docId, userId],
  );
  const row = result.rows[0];
  return row ? toPermissionEntry(row) : null;
}

/**
 * Grant or change a non-owner role. The conditional ON CONFLICT guard makes it
 * impossible to demote the owner row through this path; a conflict on the
 * owner row returns zero rows and is reported as 409 cannot_change_owner.
 */
export async function grantPermission(
  pool: Pool,
  input: { docId: string; targetEmail: string; role: GrantableRole; grantedBy: string },
): Promise<PermissionEntry> {
  const target = await findUserByEmail(pool, input.targetEmail);
  if (!target) {
    throw new HttpError(404, 'user_not_found', 'No user with that email exists');
  }
  const result = await pool.query<{ user_id: string }>(
    `INSERT INTO document_permissions (document_id, user_id, role, granted_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (document_id, user_id) DO UPDATE
       SET role = EXCLUDED.role,
           granted_by = EXCLUDED.granted_by
       WHERE document_permissions.role <> 'owner'
     RETURNING user_id`,
    [input.docId, target.id, input.role, input.grantedBy],
  );
  if ((result.rowCount ?? 0) === 0) {
    throw new HttpError(
      409,
      'cannot_change_owner',
      'The document owner already has full access and cannot be changed',
    );
  }
  const entry = await getPermissionEntry(pool, input.docId, target.id);
  if (!entry) throw new Error('Granted permission could not be read back');
  return entry;
}

export async function revokePermission(
  pool: Pool,
  docId: string,
  targetUserId: string,
): Promise<void> {
  const deleted = await pool.query<{ user_id: string }>(
    `DELETE FROM document_permissions
      WHERE document_id = $1 AND user_id = $2 AND role <> 'owner'
      RETURNING user_id`,
    [docId, targetUserId],
  );
  if ((deleted.rowCount ?? 0) > 0) return;

  const existing = await pool.query<{ role: Role }>(
    'SELECT role FROM document_permissions WHERE document_id = $1 AND user_id = $2',
    [docId, targetUserId],
  );
  const row = existing.rows[0];
  if (row?.role === 'owner') {
    throw new HttpError(409, 'cannot_remove_owner', 'The document owner cannot be removed');
  }
  throw new HttpError(404, 'not_found', 'Permission not found');
}

export async function listSnapshots(pool: Pool, docId: string): Promise<SnapshotMeta[]> {
  const result = await pool.query<SnapshotRow>(
    `SELECT ${SNAPSHOT_COLUMNS}
       FROM snapshots
      WHERE document_id = $1
      ORDER BY version DESC`,
    [docId],
  );
  return result.rows.map(toSnapshotMeta);
}

export async function getSnapshotMeta(
  pool: Pool,
  docId: string,
  version: number,
): Promise<SnapshotMeta | null> {
  const result = await pool.query<SnapshotRow>(
    `SELECT ${SNAPSHOT_COLUMNS}
       FROM snapshots
      WHERE document_id = $1 AND version = $2`,
    [docId, version],
  );
  const row = result.rows[0];
  return row ? toSnapshotMeta(row) : null;
}
