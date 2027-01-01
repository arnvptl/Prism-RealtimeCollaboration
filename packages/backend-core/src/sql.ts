/**
 * Transaction-scoped advisory lock keyed by document id.
 *
 * Both snapshot compaction (gateway) and snapshot restore (REST API) wrap
 * their state transitions in a transaction that first acquires this lock, so
 * version allocation, epoch rotation, compacted_seq updates and delta
 * deletion can never interleave for the same document.
 */
export const DOC_ADVISORY_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/**
 * Atomic append of one compressed Yjs delta.
 *
 * The UPDATE doubles as an epoch fence: if the document was restored (epoch
 * changed) the update matches zero rows and no delta is inserted, telling the
 * gateway that its in-memory room is stale.
 */
export const APPEND_DELTA_SQL = `
  WITH bumped AS (
    UPDATE documents
       SET update_seq = update_seq + 1
     WHERE id = $1 AND epoch = $2
    RETURNING id, epoch, update_seq
  )
  INSERT INTO document_updates (document_id, epoch, seq, update_data)
  SELECT id, epoch, update_seq, $3 FROM bumped
  RETURNING seq
`;
