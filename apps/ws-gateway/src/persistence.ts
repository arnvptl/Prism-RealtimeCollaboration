import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Pool, PoolClient } from 'pg';
import * as Y from 'yjs';
import {
  APPEND_DELTA_SQL,
  DOC_ADVISORY_LOCK_SQL,
  snapshotS3Key,
  type SnapshotStore,
} from '@collab/backend-core';

/**
 * Persistence model (see apps/api/migrations/002_ws_persistence.sql):
 *
 *   documents.update_seq     : last seq handed out (monotonic per epoch)
 *   documents.compacted_seq  : last seq covered by the latest snapshot
 *   document_updates(seq)    : gzip-compressed incremental Yjs update
 *   snapshots                : metadata for full-state objects in S3/MinIO
 *
 * Invariants:
 * - `seq` is a topological order of updates on a document. A replica only
 *   publishes a doc-update to Redis *after* Postgres assigned its seq, so every
 *   other replica receives updates in an order consistent with seq (updates
 *   that arrive early because of reordering wait in a pending set until the
 *   gap is filled, see `markApplied`).
 * - A snapshot with `compacted_seq = coverSeq` contains at least every update
 *   with seq <= coverSeq, so deltas <= coverSeq may be deleted atomically with
 *   updating `documents.compacted_seq` inside one transaction holding the
 *   per-document advisory lock.
 * - Every append and every compaction is fenced by `epoch`: after a restore
 *   rotates the epoch, stale gateways can neither insert deltas nor overwrite
 *   snapshot state.
 */

export interface PersistenceLogger {
  info(message: string): void;
  warn(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

export const defaultPersistenceLogger: PersistenceLogger = {
  info(message) {
    console.info(message);
  },
  warn(message, error) {
    if (error === undefined) console.warn(message);
    else console.warn(message, error);
  },
  error(message, error) {
    if (error === undefined) console.error(message);
    else console.error(message, error);
  },
};

export interface CompactionMetrics {
  recordCompaction(): void;
  recordCompactionFailure(): void;
}

export type CompactionResult =
  | { status: 'compacted'; compactedSeq: number; version: number }
  | { status: 'noop'; compactedSeq: number }
  | { status: 'stale' }
  | { status: 'failed'; error: unknown };

export type CompactionReason = 'threshold' | 'idle' | 'manual';

const SELECT_DOCUMENT_SQL = 'SELECT epoch, compacted_seq, update_seq FROM documents WHERE id = $1';
const SELECT_LATEST_SNAPSHOT_SQL =
  'SELECT s3_key FROM snapshots WHERE document_id = $1 AND epoch = $2 ORDER BY version DESC LIMIT 1';
const SELECT_DELTAS_SQL =
  'SELECT seq, update_data FROM document_updates WHERE document_id = $1 AND epoch = $2 AND seq > $3 ORDER BY seq ASC';
const SELECT_MAX_SNAPSHOT_VERSION_SQL =
  'SELECT COALESCE(MAX(version), 0)::int AS max_version FROM snapshots WHERE document_id = $1';
const INSERT_SNAPSHOT_SQL = `
  INSERT INTO snapshots (
    document_id, version, epoch, s3_key, byte_size, update_count, state_vector, content_sha256, created_by
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL)
`;
const UPDATE_COMPACTED_SEQ_SQL = 'UPDATE documents SET compacted_seq = $2 WHERE id = $1';
const DELETE_COMPACTED_DELTAS_SQL =
  'DELETE FROM document_updates WHERE document_id = $1 AND epoch = $2 AND seq <= $3';

/** Backoff delays between append attempts: one initial try + up to three retries. */
export const APPEND_RETRY_DELAYS_MS: readonly number[] = [50, 100, 250];

type DocumentRow = { epoch: number; compacted_seq: string; update_seq: string };
type SnapshotKeyRow = { s3_key: string };
type MaxVersionRow = { max_version: number };
type DeltaRow = { seq: string; update_data: Buffer };
type AppendRow = { seq: string };

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface CompactRoomStateInput {
  pool: Pool;
  snapshotStore: SnapshotStore;
  docId: string;
  epoch: number;
  /** Full Yjs state captured at compaction start (`Y.encodeStateAsUpdate`). */
  state: Uint8Array;
  /** State vector captured alongside `state` (`Y.encodeStateVector`). */
  stateVector: Uint8Array;
  /** Highest contiguous applied seq covered by `state`. */
  coverSeq: number;
  logger?: PersistenceLogger;
  metrics?: CompactionMetrics;
}

/**
 * Write one full-state snapshot for a room and delete the deltas it covers.
 *
 * Runs in a single transaction on a dedicated client:
 *   advisory lock -> re-check epoch/compacted_seq -> allocate next version ->
 *   upload state to S3 -> INSERT snapshot -> UPDATE documents.compacted_seq ->
 *   DELETE covered deltas -> COMMIT.
 *
 * Returns:
 *   'compacted' - a new snapshot covers `coverSeq`
 *   'noop'      - the database already compacted at or beyond `coverSeq` (the
 *                 row's compacted_seq is returned so the caller can catch up)
 *   'stale'     - the document row vanished or its epoch advanced (restore)
 *   'failed'    - any error; transaction rolled back, nothing changed
 */
export async function compactRoomState(input: CompactRoomStateInput): Promise<CompactionResult> {
  const { pool, snapshotStore, docId, epoch, state, stateVector, coverSeq } = input;
  const logger = input.logger ?? defaultPersistenceLogger;
  const metrics = input.metrics;

  let client: PoolClient | null = null;
  let inTransaction = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    inTransaction = true;

    // Same lock as snapshot restore in the REST API: serializes version
    // allocation, epoch rotation, compacted_seq updates and delta deletion.
    await client.query(DOC_ADVISORY_LOCK_SQL, [docId]);

    const docResult = await client.query<DocumentRow>(SELECT_DOCUMENT_SQL, [docId]);
    const row = docResult.rows[0];
    if (!row || row.epoch !== epoch) {
      await client.query('ROLLBACK');
      inTransaction = false;
      return { status: 'stale' };
    }

    const dbCompactedSeq = Number(row.compacted_seq);
    if (coverSeq <= dbCompactedSeq) {
      await client.query('COMMIT');
      inTransaction = false;
      return { status: 'noop', compactedSeq: dbCompactedSeq };
    }

    const versionResult = await client.query<MaxVersionRow>(SELECT_MAX_SNAPSHOT_VERSION_SQL, [
      docId,
    ]);
    const version = (versionResult.rows[0]?.max_version ?? 0) + 1;
    const key = snapshotS3Key(docId, version);

    // Upload before COMMIT; if the transaction later rolls back the object is
    // an unreferenced orphan and the next attempt overwrites the same key.
    await snapshotStore.put(key, state);

    await client.query(INSERT_SNAPSHOT_SQL, [
      docId,
      version,
      epoch,
      key,
      state.length,
      coverSeq - dbCompactedSeq,
      Buffer.from(stateVector),
      sha256Hex(state),
    ]);
    await client.query(UPDATE_COMPACTED_SEQ_SQL, [docId, coverSeq]);
    await client.query(DELETE_COMPACTED_DELTAS_SQL, [docId, epoch, coverSeq]);
    await client.query('COMMIT');
    inTransaction = false;

    metrics?.recordCompaction();
    return { status: 'compacted', compactedSeq: coverSeq, version };
  } catch (error) {
    if (client && inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The connection may already be broken; releasing it discards it.
      }
    }
    logger.error(
      `snapshot compaction failed for document ${docId} (epoch ${epoch}, coverSeq ${coverSeq})`,
      error,
    );
    metrics?.recordCompactionFailure();
    return { status: 'failed', error };
  } finally {
    client?.release();
  }
}

export interface LoadRoomStateOptions {
  /** Existing document to hydrate; a fresh `Y.Doc` is created when omitted. */
  doc?: Y.Doc;
}

export interface LoadedRoomState {
  doc: Y.Doc;
  /** `documents.compacted_seq`: deltas with seq <= compactedSeq are inside the snapshot. */
  compactedSeq: number;
  /** `documents.update_seq`: highest seq ever assigned in this epoch. */
  updateSeq: number;
}

interface RoomStateSnapshot {
  compactedSeq: number;
  updateSeq: number;
  snapshotKey: string | null;
  deltas: { seq: number; data: Buffer }[];
}

/**
 * Read document metadata, latest snapshot key and remaining deltas from one
 * consistent database snapshot. REPEATABLE READ prevents a concurrent
 * compaction from committing between the snapshot lookup and the delta query
 * (which could otherwise return an old snapshot plus already-deleted deltas).
 */
async function readRoomStateSnapshot(
  pool: Pool,
  docId: string,
  epoch: number,
): Promise<RoomStateSnapshot | null> {
  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    inTransaction = true;

    const docResult = await client.query<DocumentRow>(SELECT_DOCUMENT_SQL, [docId]);
    const row = docResult.rows[0];
    if (!row || row.epoch !== epoch) {
      await client.query('COMMIT');
      inTransaction = false;
      return null;
    }

    const compactedSeq = Number(row.compacted_seq);
    const snapResult = await client.query<SnapshotKeyRow>(SELECT_LATEST_SNAPSHOT_SQL, [
      docId,
      epoch,
    ]);
    const deltaResult = await client.query<DeltaRow>(SELECT_DELTAS_SQL, [docId, epoch, compactedSeq]);

    await client.query('COMMIT');
    inTransaction = false;

    return {
      compactedSeq,
      updateSeq: Number(row.update_seq),
      snapshotKey: snapResult.rows[0]?.s3_key ?? null,
      deltas: deltaResult.rows.map((delta) => ({
        seq: Number(delta.seq),
        data: delta.update_data,
      })),
    };
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore: the original error is more useful.
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Rebuild the in-memory Yjs state of a document for `epoch` from durable
 * storage: latest snapshot (if any) followed by every delta with
 * seq > compacted_seq in ascending seq order.
 *
 * Returns null when the document does not exist or its epoch differs from
 * `epoch` (for example because a restore rotated the epoch).
 */
export async function loadRoomState(
  pool: Pool,
  snapshotStore: SnapshotStore,
  docId: string,
  epoch: number,
  options: LoadRoomStateOptions = {},
): Promise<LoadedRoomState | null> {
  const suppliedDoc = options.doc;
  const doc = suppliedDoc ?? new Y.Doc();

  let state: RoomStateSnapshot | null;
  try {
    state = await readRoomStateSnapshot(pool, docId, epoch);
  } catch (error) {
    if (!suppliedDoc) doc.destroy();
    throw error;
  }
  if (state === null) {
    if (!suppliedDoc) doc.destroy();
    return null;
  }

  try {
    if (state.snapshotKey !== null) {
      const snapshotBytes = await snapshotStore.get(state.snapshotKey);
      Y.applyUpdate(doc, snapshotBytes);
    }
    for (const delta of state.deltas) {
      // Deliberately not passing transaction origin: loading is local state
      // reconstruction and happens before any listener is attached.
      Y.applyUpdate(doc, gunzipSync(delta.data));
    }
  } catch (error) {
    if (!suppliedDoc) doc.destroy();
    throw error;
  }

  return { doc, compactedSeq: state.compactedSeq, updateSeq: state.updateSeq };
}

export interface RoomPersistenceOptions {
  pool: Pool;
  snapshotStore: SnapshotStore;
  docId: string;
  epoch: number;
  doc: Y.Doc;
  /** `documents.compacted_seq` read when the room was loaded. */
  initialCompactedSeq: number;
  /**
   * Highest contiguous applied seq when the room was loaded. Loaded deltas
   * are contiguous (compactedSeq+1 .. updateSeq) and already applied, so this
   * defaults to `initialCompactedSeq` and the room passes the loaded
   * `updateSeq`.
   */
  initialContiguousSeq?: number;
  snapshotUpdateThreshold: number;
  snapshotIdleMs: number;
  logger?: PersistenceLogger;
  metrics?: CompactionMetrics;
  /** Called when the idle timer fires (after any pending compaction finished). */
  onIdle?: () => void;
  /** Called when Postgres reports that this room's epoch is stale. */
  onStale?: () => void;
}

/**
 * Per-room durable persistence engine.
 *
 * All database writes for one document room go through a single promise chain
 * (`enqueue`) so that:
 * - deltas are appended in the same order the updates were observed locally,
 *   giving Postgres seq assignment the same topological order, and
 * - compaction can never interleave with an append (the compaction task
 *   captures the doc state and coverSeq only after earlier appends settled).
 * The chain tail never rejects; individual task promises may reject so the
 * room can react to a permanent append failure.
 */
export class RoomPersistence {
  readonly docId: string;
  readonly epoch: number;

  private readonly pool: Pool;
  private readonly snapshotStore: SnapshotStore;
  private readonly doc: Y.Doc;
  private readonly snapshotUpdateThreshold: number;
  private readonly snapshotIdleMs: number;
  private readonly logger: PersistenceLogger;
  private readonly metrics: CompactionMetrics | undefined;
  private readonly onIdle: (() => void) | undefined;
  private readonly onStale: (() => void) | undefined;

  private contiguousSeqValue: number;
  private lastCompactedSeqValue: number;
  /** Applied seqs above a gap, waiting for the missing seqs to arrive. */
  private readonly pendingSeqs = new Set<number>();
  private queueTail: Promise<void> = Promise.resolve();
  private pendingCompaction: Promise<CompactionResult> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleResetSuppressed = false;
  private stopped = false;

  constructor(options: RoomPersistenceOptions) {
    this.pool = options.pool;
    this.snapshotStore = options.snapshotStore;
    this.docId = options.docId;
    this.epoch = options.epoch;
    this.doc = options.doc;
    this.snapshotUpdateThreshold = options.snapshotUpdateThreshold;
    this.snapshotIdleMs = options.snapshotIdleMs;
    this.logger = options.logger ?? defaultPersistenceLogger;
    this.metrics = options.metrics;
    this.onIdle = options.onIdle;
    this.onStale = options.onStale;
    this.lastCompactedSeqValue = options.initialCompactedSeq;
    this.contiguousSeqValue = options.initialContiguousSeq ?? options.initialCompactedSeq;

    // Uncompacted deltas loaded from disk: start counting down to an idle
    // compaction and catch up immediately if the threshold is already met.
    if (this.contiguousSeqValue > this.lastCompactedSeqValue) {
      this.resetIdleTimer();
      this.checkThreshold();
    }
  }

  /** Highest seq such that every update with seq <= contiguousSeq is applied locally. */
  get contiguousSeq(): number {
    return this.contiguousSeqValue;
  }

  /** Highest seq durably covered by a snapshot (or a noop against a newer DB compaction). */
  get lastCompactedSeq(): number {
    return this.lastCompactedSeqValue;
  }

  /** Number of applied seqs waiting above a gap. */
  get pendingSeqCount(): number {
    return this.pendingSeqs.size;
  }

  // ---------------------------------------------------------------------------
  // Delta appends
  // ---------------------------------------------------------------------------

  /** Queue an append of `update`; resolves with its DB seq, or null when fenced by epoch. */
  appendUpdate(update: Uint8Array): Promise<number | null> {
    return this.enqueue(() => this.appendWithRetry(update));
  }

  /** Alias for `appendUpdate` kept for callers that think in terms of the queue. */
  enqueueAppend(update: Uint8Array): Promise<number | null> {
    return this.appendUpdate(update);
  }

  private async appendWithRetry(update: Uint8Array): Promise<number | null> {
    const compressed = gzipSync(update);
    let lastError: unknown;

    // Initial attempt plus up to APPEND_RETRY_DELAYS_MS.length retries.
    for (let attempt = 0; attempt <= APPEND_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        const result = await this.pool.query<AppendRow>(APPEND_DELTA_SQL, [
          this.docId,
          this.epoch,
          compressed,
        ]);
        const row = result.rows[0];
        if (!row) {
          // Zero rows updated: the document was restored (epoch changed) or
          // deleted. Not an error - the caller invalidates this stale room.
          return null;
        }
        const seq = Number(row.seq);
        if (!Number.isSafeInteger(seq) || seq < 1) {
          throw new Error(`APPEND_DELTA_SQL returned an invalid seq: ${String(row.seq)}`);
        }
        return seq;
      } catch (error) {
        lastError = error;
        const delay = APPEND_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) break;
        await sleep(delay);
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to append Yjs update for document ${this.docId}: ${String(lastError)}`);
  }

  // ---------------------------------------------------------------------------
  // Contiguous seq tracking, threshold and idle timers
  // ---------------------------------------------------------------------------

  /**
   * Record that `seq` has been applied to the in-memory doc (remote updates:
   * when received from Redis; local updates: once Postgres assigned the seq
   * and the delta is durable). Out-of-order seqs wait in `pendingSeqs` until
   * the gap below them is filled.
   */
  markApplied(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    if (seq <= this.contiguousSeqValue) return;

    this.pendingSeqs.add(seq);
    let next = this.contiguousSeqValue + 1;
    while (this.pendingSeqs.has(next)) {
      this.pendingSeqs.delete(next);
      this.contiguousSeqValue = next;
      next += 1;
    }

    this.noteActivity();
    this.checkThreshold();
  }

  /** Schedule a compaction when the uncompacted contiguous range reaches the threshold. */
  checkThreshold(): void {
    if (this.stopped) return;
    if (this.contiguousSeqValue - this.lastCompactedSeqValue >= this.snapshotUpdateThreshold) {
      void this.enqueueCompaction('threshold');
    }
  }

  /** Reset the idle countdown (no-op while the room is empty or stopped). */
  noteActivity(): void {
    if (this.stopped) return;
    if (this.idleResetSuppressed) return;
    this.resetIdleTimer();
  }

  /**
   * Called when the room becomes empty: suppress further resets so the running
   * countdown can finish, starting one if no timer is armed.
   */
  ensureIdleTimer(): void {
    if (this.stopped) return;
    this.idleResetSuppressed = true;
    if (this.idleTimer === null) this.resetIdleTimer();
  }

  /** Called when a client joins: resume normal idle resets with a fresh countdown. */
  resumeIdleResets(): void {
    if (this.stopped) return;
    this.idleResetSuppressed = false;
    this.resetIdleTimer();
  }

  private resetIdleTimer(): void {
    if (this.stopped) return;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.handleIdle();
    }, this.snapshotIdleMs);
  }

  private async handleIdle(): Promise<void> {
    if (this.stopped) return;
    try {
      if (this.contiguousSeqValue > this.lastCompactedSeqValue) {
        await this.enqueueCompaction('idle');
      }
    } finally {
      if (!this.stopped) {
        try {
          this.onIdle?.();
        } catch (error) {
          this.logger.error(`onIdle callback failed for document ${this.docId}`, error);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Compaction
  // ---------------------------------------------------------------------------

  /**
   * Queue a compaction, coalescing with a request that is already queued but
   * has not started yet. Once the task starts, the coalescing slot is cleared
   * so updates arriving during the run can schedule a follow-up compaction.
   */
  enqueueCompaction(reason: CompactionReason = 'manual'): Promise<CompactionResult> {
    if (this.stopped) {
      return Promise.resolve({ status: 'noop', compactedSeq: this.lastCompactedSeqValue });
    }
    if (this.pendingCompaction) return this.pendingCompaction;

    const task = this.enqueue(async (): Promise<CompactionResult> => {
      this.pendingCompaction = null;
      return this.runCompaction(reason);
    }).catch((error: unknown): CompactionResult => ({ status: 'failed', error }));
    this.pendingCompaction = task;
    return task;
  }

  /** Queue a compaction task. */
  compact(): Promise<CompactionResult> {
    return this.enqueueCompaction('manual');
  }

  private async runCompaction(reason: CompactionReason): Promise<CompactionResult> {
    if (this.stopped) {
      return { status: 'noop', compactedSeq: this.lastCompactedSeqValue };
    }
    const coverSeq = this.contiguousSeqValue;
    if (coverSeq <= this.lastCompactedSeqValue) {
      return { status: 'noop', compactedSeq: this.lastCompactedSeqValue };
    }

    // Capture synchronously, before the first await: the snapshot reflects the
    // doc at this point and claims coverage of every update <= coverSeq. The
    // doc may also contain applied updates whose seq is not yet counted in
    // coverSeq (local updates still being appended, or reordered remote ones);
    // that is safe because Yjs updates are idempotent and those deltas stay in
    // document_updates until a later compaction covers them.
    const state = Y.encodeStateAsUpdate(this.doc);
    const stateVector = Y.encodeStateVector(this.doc);

    this.logger.info(
      `compacting document ${this.docId} (${reason}): epoch=${this.epoch} coverSeq=${coverSeq} bytes=${state.length}`,
    );

    const result = await compactRoomState({
      pool: this.pool,
      snapshotStore: this.snapshotStore,
      docId: this.docId,
      epoch: this.epoch,
      state,
      stateVector,
      coverSeq,
      logger: this.logger,
      metrics: this.metrics,
    });

    if (result.status === 'compacted' || result.status === 'noop') {
      this.lastCompactedSeqValue = Math.max(this.lastCompactedSeqValue, result.compactedSeq);
    } else if (result.status === 'stale') {
      this.logger.warn(
        `compaction fenced for document ${this.docId}: epoch ${this.epoch} is no longer current`,
      );
      try {
        this.onStale?.();
      } catch (error) {
        this.logger.error(`onStale callback failed for document ${this.docId}`, error);
      }
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Queue and lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Append `task` to the per-room serialized queue. The chain stored in
   * `queueTail` swallows rejections so one failed task never poisons the
   * queue; the returned promise still rejects for the caller.
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queueTail.then(task);
    this.queueTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Wait until every task queued so far (including cascaded ones) has settled. Never rejects. */
  async flush(): Promise<void> {
    let observed: Promise<void>;
    do {
      observed = this.queueTail;
      await observed;
    } while (observed !== this.queueTail);
  }

  /** Stop timers and suppress new idle resets / compactions. The queue keeps draining. */
  stop(): void {
    this.stopped = true;
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
