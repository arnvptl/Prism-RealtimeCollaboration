-- Durable incremental Yjs update log (binary deltas, gzip-compressed).
-- Together with `documents.epoch / update_seq / compacted_seq` and the `snapshots`
-- table this implements: append delta -> compact every N updates (or idle) into an
-- S3 snapshot -> delete the deltas that the snapshot covers.

CREATE TABLE document_updates (
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  -- Epoch fences stale writers after a snapshot restore.
  epoch integer NOT NULL,
  -- Per-document, per-epoch sequence assigned atomically with the UPDATE in APPEND_DELTA_SQL.
  seq bigint NOT NULL,
  -- gzip-compressed incremental Yjs update (Y.encodeStateAsUpdate delta).
  update_data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, epoch, seq),
  CONSTRAINT document_updates_epoch_check CHECK (epoch >= 0),
  CONSTRAINT document_updates_seq_check CHECK (seq >= 1),
  CONSTRAINT document_updates_payload_check CHECK (octet_length(update_data) > 0)
);
