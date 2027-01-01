# ADR 0002: Snapshot Compaction and Tombstone Growth

- **Status:** Accepted
- **Date:** 2027-01-01
- **Deciders:** Platform / persistence team
- **Related:** ADR 0001, ADR 0003, `packages/backend-core/src/sql.ts`

## Context

Yjs deletes content logically: a deletion marks items as deleted, but their identifiers and causal history stay in the document so that late or offline updates can still be integrated correctly (ADR 0001). A document edited for months therefore accumulates tombstones and metadata that no longer correspond to visible text.

Persistence mirrors that model: every accepted edit is appended as a gzip-compressed incremental Yjs update to `document_updates` (`document_id, epoch, seq, update_data`), while `documents` tracks `epoch`, `update_seq` and `compacted_seq`. Without compaction, opening a room would replay every update since the document was created, and the delta table would grow without bound. The system automatically checkpoints snapshots every 1,000 updates or 60 seconds of idle time, with version metadata in PostgreSQL and snapshot bytes in S3/MinIO. A user can also restore an old snapshot from the version-history drawer, after which offline clients that still hold pre-restore state must not resurrect discarded edits.

## Decision

### 1. Append path and ordering invariant

A gateway room appends each durable update with `APPEND_DELTA_SQL` (`packages/backend-core/src/sql.ts`): a single statement that increments `documents.update_seq` **only where `epoch` still matches**, and inserts the delta with the returned `seq`. Only after that statement commits does the gateway publish the update envelope (`{ kind: 'doc-update', origin, seq, payload }`) to Redis `doc:{docId}`, tagged with its 36-char `INSTANCE_ID`. Peers ignore envelopes whose `origin` is themselves.

The `UPDATE` takes a row lock on the document until commit, so transactions receive `seq` in commit order: when `seq = n` is visible, every `1..n-1` in that epoch is already committed. Sequence order is therefore a topological order of the delta log, even if Pub/Sub delivery arrives out of order. This is what makes a **contiguous seq prefix** safe to snapshot.

### 2. Automatic compaction trigger

Each active room counts durable updates since its last snapshot and tracks its last edit time. It compacts when either threshold is reached (`SNAPSHOT_UPDATE_THRESHOLD`, default 1000; `SNAPSHOT_IDLE_MS`, default 60000) and on idle room eviction if the room has uncompacted deltas. The e2e CI job overrides them to `10` and `5000` ms so tests observe versions quickly.

### 3. Snapshot transaction

Compaction runs in one PostgreSQL transaction guarded by `pg_advisory_xact_lock(hashtextextended(docId, 0))` (`DOC_ADVISORY_LOCK_SQL`), the same lock the restore endpoint takes, so compaction and restore can never interleave for a document:

1. Re-read `documents.epoch`, `update_seq`, `compacted_seq`; abort if the room's epoch differs.
2. Compute `contiguousSeq`: the highest seq `<= update_seq` such that every delta in `(compacted_seq, contiguousSeq]` is durable **and** reflected in the in-memory `Y.Doc`. Deltas beyond that point are not covered by the snapshot and are never deleted.
3. Encode the full state with `Y.encodeStateAsUpdate(doc)`, the state vector with `Y.encodeStateVector(doc)`, and `SHA-256` over the encoded bytes.
4. Allocate `version = COALESCE(MAX(version), 0) + 1` for the document and upload the bytes to S3 at `documents/{docId}/snapshots/v{version}.bin` (`snapshotS3Key` in `packages/backend-core/src/snapshot-keys.ts`).
5. `INSERT INTO snapshots` with `document_id, version, epoch, s3_key, byte_size, update_count, state_vector, content_sha256, created_by = NULL`.
6. `UPDATE documents SET compacted_seq = contiguousSeq` and `DELETE FROM document_updates WHERE document_id = $1 AND epoch = $2 AND seq <= $3`.
7. Commit.

On any failure (S3 unreachable, DB error) the transaction rolls back: the `snapshots` row and `compacted_seq` change disappear and **all deltas remain**. The gateway keeps serving from memory and retries at the next threshold or idle trigger. An S3 object uploaded before a rollback is an orphan at a key that the next successful attempt reuses (or that a bucket lifecycle rule removes).

### 4. Loading a room

To materialise a room, a gateway (re)reads the latest snapshot by `version` for the document, fetches its S3 object, verifies `content_sha256`, applies it to a fresh `Y.Doc`, then loads `document_updates` for `(document_id, epoch)` with `seq > compacted_seq` in ascending order and applies each. It then subscribes to `doc:{docId}`. Any replica can build the room the same way, so no warm standby or sticky session is needed.

### 5. Stale offline clients survive compaction

Compaction never invalidates clients that have been offline for weeks. Suppose client **C** goes offline on day 0 at state vector `SV0`. While C is away, other users produce **100,000 updates**; with the 1,000-update threshold the document is compacted roughly **100 times**, producing snapshots `v1..v100` and deleting every covered delta from `document_updates`. The latest snapshot contains the full current CRDT state, including all tombstones and struct IDs.

On day 21 C reconnects and sends its sync step 1 carrying `SV0` (which includes its clock and its 40 offline edits). The gateway, holding the room loaded from `v100` plus the few deltas after the last compaction, answers with `Y.encodeStateAsUpdate(serverDoc, SV0)`. That diff contains every struct and every deletion C is missing, even though the original deltas were deleted from PostgreSQL long ago. C applies the diff, uploads its own pending structs as a normal update, the gateway appends it with a new `seq` and broadcasts it. C's offline edits merge as ordinary concurrent Yjs operations. The cost is a larger one-time diff on reconnect, not lost data.

### 6. What compaction does NOT do

- It does **not** strip Yjs tombstones or identifiers from the live state. Yjs GC may reclaim deleted content, but item IDs/deletion metadata remain to preserve causal integration for stale clients. Only a product-level decision to reject stale offline clients (epoch reset) could drop that history; we do not do that while offline editing is a supported workflow.
- It does **not** keep fine-grained history. Restore points are snapshot versions, not every keystroke; deleted deltas are gone from PostgreSQL by design.
- It does **not** automatically delete old snapshots. All versions remain restorable so the version-history UI works. Retention (for example keeping the newest N plus daily/weekly checkpoints) is a future policy that must delete the `snapshots` row and S3 object together.
- It never snapshots awareness: cursors and names are not part of `Y.Doc` and are never stored.

### 7. Snapshot restore and epoch rotation

`POST /api/documents/:id/restore` (`{ version }`) runs in `apps/api`: take `DOC_ADVISORY_LOCK_SQL`; read the target snapshot row, fetch and verify its S3 bytes; insert a new snapshot with `version = max + 1`, `epoch + 1`, the restored state bytes and `restored_from = target.id`; upload the new S3 object; update `documents` to `epoch = epoch + 1`, `update_seq = 0`, `compacted_seq = 0` and delete the document's `document_updates` rows. After commit it publishes `DocumentRestoredEvent` on Redis `doc-ctrl:{docId}` (`packages/backend-core/src/redis-channels.ts`).

Gateways PSUBSCRIBE to `doc-ctrl:*`. A gateway holding the room closes every socket with code `4010` (`WS_CLOSE.DOCUMENT_RESTORED`, reason `document_restored`) and evicts the room. Any gateway still holding an old epoch fails its next append because the epoch fence matches zero rows, and closes with `stale_epoch`. Clients wipe IndexedDB and resync from scratch. Without this rotation, a stale client could upload pre-restore structs that resurrect discarded content; with it, the restore is a clean epoch boundary.

### 8. Monitoring and failure handling

- Backlog per document: `documents.update_seq - documents.compacted_seq`, plus row counts in `document_updates`; steady growth across all documents means compaction is failing.
- Gateway metrics on `:4001/metrics` include `websocket_active_connections`, `yjs_update_size_bytes`, `sync_broadcast_latency_ms` and the compaction counters `compaction_total` / `compaction_failures_total` (`apps/ws-gateway/src/metrics.ts`); failures also show up as gateway error logs and a rising `update_seq - compacted_seq`.
- S3 outage: compaction rolls back, deltas stay, retries continue; existing rooms keep serving. PostgreSQL outage: appends fail and the room cannot persist; clients keep local state and resync later. Snapshot corruption is detected by `content_sha256` on load/restore before bytes apply.

## Consequences

- Rooms load in bounded time: at most one snapshot plus fewer than the threshold's worth of deltas (plus whatever arrives while active).
- PostgreSQL holds only recent deltas; S3 holds compact full states; `snapshots` stays a small, queryable version index. Restores are linearised against compaction and cannot be undone by stale clients.
- Snapshot size still grows with CRDT history metadata; this is accepted and revisited if snapshot load time or S3 cost becomes material.

## Alternatives considered

- **Keep every delta forever, no snapshots.** Simplest write path, but room load time and storage grow without bound; violates the 1,000-update/60 s requirement.
- **Store snapshots in PostgreSQL `bytea`.** Removes S3 dependency for snapshots but bloats the database and backups; S3 is already required for binary snapshots.
- **Compact on a separate background worker.** Avoids using gateway CPU, but requires finding which replica holds the latest in-memory state or reloading the room; per-room compaction on the owning replica with an advisory lock is simpler and safe.
- **Hard-delete history on restore (truncate state, new Yjs client ID).** Would break stale offline clients silently (their structs would be integrated as new concurrent edits). Epoch rotation plus `4010` close is explicit and recoverable.
