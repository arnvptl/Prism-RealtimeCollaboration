import { z } from 'zod';
import { emailSchema } from './auth';
import { GRANTABLE_ROLES, type Role } from './roles';

const titleSchema = z.string().trim().min(1, 'Title is required').max(200, 'Title is too long');

export const createDocumentSchema = z.object({
  title: titleSchema,
});

export const updateDocumentSchema = z.object({
  title: titleSchema,
});

export const documentIdSchema = z.uuid('Invalid document id');
export const userIdSchema = z.uuid('Invalid user id');

export const grantPermissionSchema = z.object({
  email: emailSchema,
  role: z.enum(GRANTABLE_ROLES),
});

export const restoreSnapshotSchema = z.object({
  version: z.number().int('Version must be an integer').min(1, 'Version must be >= 1'),
});

/** Path versions arrive as strings; coercion turns "3" into 3 and rejects "abc" / "1.5". */
export const snapshotVersionSchema = z.coerce
  .number('Version must be a positive integer')
  .int('Version must be an integer')
  .min(1, 'Version must be >= 1');

export type CreateDocumentInput = z.infer<typeof createDocumentSchema>;
export type UpdateDocumentInput = z.infer<typeof updateDocumentSchema>;
export type GrantPermissionInput = z.infer<typeof grantPermissionSchema>;
export type RestoreSnapshotInput = z.infer<typeof restoreSnapshotSchema>;

export interface DocumentSummary {
  id: string;
  title: string;
  ownerId: string;
  /** The requesting user's role on this document. */
  role: Role;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentResponse {
  document: DocumentSummary;
}

export interface DocumentListResponse {
  documents: DocumentSummary[];
}

export interface PermissionEntry {
  documentId: string;
  userId: string;
  email: string;
  displayName: string;
  role: Role;
  grantedBy: string | null;
  createdAt: string;
}

export interface PermissionListResponse {
  permissions: PermissionEntry[];
}

export interface PermissionResponse {
  permission: PermissionEntry;
}

export interface SnapshotMeta {
  id: string;
  documentId: string;
  /** Monotonic per-document snapshot version (starts at 1, never reused). */
  version: number;
  /** Document epoch in which this snapshot was produced. */
  epoch: number;
  /** Object-storage key of the full Yjs state update. */
  s3Key: string;
  byteSize: number;
  /** Number of incremental updates compacted into this snapshot. */
  updateCount: number;
  /** SHA-256 of the stored Yjs state bytes (lower-case hex). */
  contentSha256: string;
  /** User who created the snapshot; null for automatic checkpoints. */
  createdBy: string | null;
  /** Snapshot this one was restored from, if any. */
  restoredFrom: string | null;
  createdAt: string;
}

export interface SnapshotListResponse {
  snapshots: SnapshotMeta[];
}

export interface SnapshotResponse {
  snapshot: SnapshotMeta;
}

/** POST /api/documents/:id/restore returns the newly created snapshot. */
export type RestoreSnapshotResponse = SnapshotResponse;
