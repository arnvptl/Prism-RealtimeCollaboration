import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import {
  DOC_ADVISORY_LOCK_SQL,
  snapshotS3Key,
  type DocumentRestoredEvent,
  type SnapshotStore,
} from '@collab/backend-core';
import { canRestore, type Role, type SnapshotMeta } from '@collab/shared';
import { HttpError } from '../errors';
import {
  SNAPSHOT_COLUMNS,
  toSnapshotMeta,
  type DocumentRow,
  type SnapshotRow,
} from './documents';

/** Publishes control events to gateways (Redis Pub/Sub in production). */
export interface ControlPublisher {
  publishDocumentRestored(event: DocumentRestoredEvent): Promise<void>;
}

export interface RestoreSnapshotParams {
  docId: string;
  version: number;
  userId: string;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Restore a historical snapshot as the new current document state.
 *
 * Transactional plan (serialized against compaction by the per-document
 * advisory lock, and against delta appends by the documents row lock):
 *   1. lock document + verify owner/editor membership;
 *   2. load the target snapshot bytes from object storage and verify SHA-256;
 *   3. store them under a new monotonically increasing snapshot version in a
 *      new epoch (restored_from points at the target);
 *   4. rotate the epoch, reset update/compacted sequence counters, delete all
 *      old deltas;
 *   5. after commit, publish `document-restored` so gateways evict stale rooms
 *      and close clients with 4010 (clients wipe local state and resync).
 *
 * Epoch rotation is what prevents a stale client from resurrecting edits made
 * after the restored snapshot: appends carrying the old epoch are fenced out
 * by the SQL in APPEND_DELTA_SQL.
 */
export async function restoreSnapshot(
  pool: Pool,
  snapshotStore: SnapshotStore,
  controlPublisher: ControlPublisher,
  params: RestoreSnapshotParams,
): Promise<SnapshotMeta> {
  const { docId, version, userId } = params;
  const client = await pool.connect();
  let restored: SnapshotMeta;
  let event: DocumentRestoredEvent;

  try {
    await client.query('BEGIN');
    await client.query(DOC_ADVISORY_LOCK_SQL, [docId]);

    const docResult = await client.query<DocumentRow>(
      `SELECT id, title, owner_id, epoch, update_seq, compacted_seq, created_at, updated_at
         FROM documents
        WHERE id = $1
          FOR UPDATE`,
      [docId],
    );
    const doc = docResult.rows[0];
    if (!doc) throw new HttpError(404, 'document_not_found', 'Document not found');

    const roleResult = await client.query<{ role: Role }>(
      'SELECT role FROM document_permissions WHERE document_id = $1 AND user_id = $2',
      [docId, userId],
    );
    const role = roleResult.rows[0]?.role;
    if (!role) throw new HttpError(404, 'document_not_found', 'Document not found');
    if (!canRestore(role)) {
      throw new HttpError(403, 'forbidden', 'Only owners and editors can restore snapshots');
    }

    const targetResult = await client.query<SnapshotRow>(
      `SELECT ${SNAPSHOT_COLUMNS}
         FROM snapshots
        WHERE document_id = $1 AND version = $2`,
      [docId, version],
    );
    const target = targetResult.rows[0];
    if (!target) {
      throw new HttpError(404, 'snapshot_not_found', `Snapshot v${version} not found`);
    }

    let bytes: Uint8Array;
    try {
      bytes = await snapshotStore.get(target.s3_key);
    } catch {
      throw new HttpError(
        502,
        'snapshot_unavailable',
        `Snapshot v${version} could not be loaded from object storage`,
      );
    }
    const checksum = sha256Hex(bytes);
    if (checksum !== target.content_sha256) {
      throw new HttpError(
        502,
        'snapshot_unavailable',
        `Snapshot v${version} failed integrity verification`,
      );
    }

    const maxResult = await client.query<{ max_version: number }>(
      'SELECT COALESCE(MAX(version), 0)::int AS max_version FROM snapshots WHERE document_id = $1',
      [docId],
    );
    const newVersion = (maxResult.rows[0]?.max_version ?? 0) + 1;
    const newEpoch = doc.epoch + 1;
    const newKey = snapshotS3Key(docId, newVersion);

    try {
      await snapshotStore.put(newKey, bytes);
    } catch {
      throw new HttpError(
        502,
        'snapshot_unavailable',
        'Failed to store the restored snapshot in object storage',
      );
    }

    const insertResult = await client.query<SnapshotRow>(
      `INSERT INTO snapshots
         (document_id, version, epoch, s3_key, byte_size, update_count, state_vector,
          content_sha256, created_by, restored_from)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8, $9)
       RETURNING ${SNAPSHOT_COLUMNS}`,
      [
        docId,
        newVersion,
        newEpoch,
        newKey,
        bytes.byteLength,
        target.state_vector,
        checksum,
        userId,
        target.id,
      ],
    );
    const inserted = insertResult.rows[0];
    if (!inserted) throw new Error('INSERT INTO snapshots returned no row');

    await client.query(
      'UPDATE documents SET epoch = $2, update_seq = 0, compacted_seq = 0 WHERE id = $1',
      [docId, newEpoch],
    );
    await client.query('DELETE FROM document_updates WHERE document_id = $1', [docId]);
    await client.query('COMMIT');

    restored = toSnapshotMeta(inserted);
    event = {
      type: 'document-restored',
      docId,
      epoch: newEpoch,
      snapshotVersion: newVersion,
      restoredFromVersion: version,
      restoredBy: userId,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  // Publishing is best effort: the restore is already durable. If Redis is
  // unreachable, gateways still fence stale rooms on the next connection
  // (epoch check) or the next local append (epoch-fenced UPDATE).
  try {
    await controlPublisher.publishDocumentRestored(event);
  } catch (error) {
    console.error(
      '[api] failed to publish document-restored event; gateways will fence on next epoch check',
      error,
    );
  }

  return restored;
}
