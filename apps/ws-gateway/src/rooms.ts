import { performance } from 'node:perf_hooks';
import type { Pool } from 'pg';
import * as Y from 'yjs';
import { WS_CLOSE, WS_CLOSE_REASON } from '@collab/shared';
import type { DocumentControlEvent, SnapshotStore } from '@collab/backend-core';
import type { GatewayMetrics } from './metrics';
import {
  loadRoomState,
  type LoadedRoomState,
  type PersistenceLogger,
} from './persistence';
import { REMOTE_ORIGIN, Room, type RoomDestroyOptions, type RoomHost } from './room';

/** The document row is missing or its epoch no longer matches the expected epoch. */
export class RoomUnavailableError extends Error {
  readonly docId: string;
  readonly expectedEpoch: number;

  constructor(docId: string, expectedEpoch: number) {
    super(`Document ${docId} is not available at epoch ${expectedEpoch}`);
    this.name = 'RoomUnavailableError';
    this.docId = docId;
    this.expectedEpoch = expectedEpoch;
  }
}

export interface RoomManagerOptions {
  pool: Pool;
  snapshotStore: SnapshotStore;
  metrics: GatewayMetrics;
  logger?: PersistenceLogger;
  instanceId: string;
  snapshotUpdateThreshold: number;
  snapshotIdleMs: number;
  publishDocUpdate: (docId: string, seq: number, update: Uint8Array) => Promise<void>;
  publishAwareness: (docId: string, awarenessUpdate: Uint8Array) => void;
}

/**
 * Registry of live rooms on this replica.
 *
 * Ownership rules:
 * - A room is created at most once per document at a time (`creating` dedupes
 *   concurrent joins while the state loads from Postgres + S3).
 * - Invalidation always removes the room from `rooms` BEFORE closing sockets
 *   or tearing anything down, so no stale room is ever reachable again.
 * - Fake-timers/idle eviction and restore control events go through the same
 *   `invalidateRoom` path.
 */
export class RoomManager implements RoomHost {
  readonly pool: Pool;
  readonly snapshotStore: SnapshotStore;
  readonly metrics: GatewayMetrics;
  readonly logger: PersistenceLogger;
  readonly snapshotUpdateThreshold: number;
  readonly snapshotIdleMs: number;

  private readonly instanceId: string;
  private readonly publishDocUpdateImpl: RoomManagerOptions['publishDocUpdate'];
  private readonly publishAwarenessImpl: RoomManagerOptions['publishAwareness'];

  private readonly rooms = new Map<string, Room>();
  private readonly creating = new Map<string, Promise<Room>>();
  /**
   * Highest epoch announced by a `document-restored` control event per
   * document. Lets a join that raced with a restore open the new epoch
   * immediately, even if its permission query read the pre-restore epoch.
   */
  private readonly announcedEpochs = new Map<string, number>();
  private readonly pendingTeardowns = new Set<Promise<void>>();

  constructor(options: RoomManagerOptions) {
    this.pool = options.pool;
    this.snapshotStore = options.snapshotStore;
    this.metrics = options.metrics;
    this.logger = options.logger ?? consoleLoggerFallback;
    this.instanceId = options.instanceId;
    this.snapshotUpdateThreshold = options.snapshotUpdateThreshold;
    this.snapshotIdleMs = options.snapshotIdleMs;
    this.publishDocUpdateImpl = options.publishDocUpdate;
    this.publishAwarenessImpl = options.publishAwareness;
  }

  /** Number of live rooms on this replica. */
  get size(): number {
    return this.rooms.size;
  }

  getRoom(docId: string): Room | undefined {
    return this.rooms.get(docId);
  }

  // ---------------------------------------------------------------------------
  // RoomHost implementation (called by rooms)
  // ---------------------------------------------------------------------------

  publishDocUpdate(docId: string, seq: number, update: Uint8Array): Promise<void> {
    return this.publishDocUpdateImpl(docId, seq, update);
  }

  publishAwareness(docId: string, awarenessUpdate: Uint8Array): void {
    this.publishAwarenessImpl(docId, awarenessUpdate);
  }

  onRoomIdle(room: Room): void {
    this.evictIfIdle(room.docId, room);
  }

  onRoomStale(room: Room): void {
    // Epoch fence tripped (append saw zero rows, or compaction saw an epoch
    // mismatch): the document was restored or deleted. Clients must reconnect.
    this.invalidateRoom(room.docId, room, WS_CLOSE.DOCUMENT_RESTORED, WS_CLOSE_REASON.STALE_EPOCH, {
      epochInvalidated: true,
    });
  }

  onRoomFailure(room: Room): void {
    // Durable persistence failed after retries: close everybody with 1011 and
    // drop the room. destroy() performs the single close loop.
    this.invalidateRoom(
      room.docId,
      room,
      WS_CLOSE.INTERNAL_ERROR,
      WS_CLOSE_REASON.PERSISTENCE_FAILURE,
    );
  }

  // ---------------------------------------------------------------------------
  // Room lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Return the room for `docId` at `expectedEpoch` or newer, loading it from
   * durable storage if necessary.
   *
   * - Existing room with epoch < expected: closed with 4010 'stale_epoch',
   *   evicted, then a fresh room is loaded.
   * - Existing room with epoch >= expected: reused (the room's epoch is newer
   *   when a restore completed after the caller's permission query).
   * - Concurrent callers share a single creation promise.
   */
  async getOrCreate(docId: string, expectedEpoch: number): Promise<Room> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const targetEpoch = Math.max(expectedEpoch, this.announcedEpochs.get(docId) ?? 0);

      const existing = this.rooms.get(docId);
      if (existing) {
        if (existing.epoch >= targetEpoch) return existing;
        this.invalidateRoom(
          docId,
          existing,
          WS_CLOSE.DOCUMENT_RESTORED,
          WS_CLOSE_REASON.STALE_EPOCH,
          { epochInvalidated: true },
        );
      }

      const inflight = this.creating.get(docId);
      if (inflight) {
        const room = await inflight;
        const currentTarget = Math.max(expectedEpoch, this.announcedEpochs.get(docId) ?? 0);
        if (room.epoch >= currentTarget && !room.isDestroyed && this.rooms.get(docId) === room) {
          return room;
        }
        // The concurrent creation produced an older-epoch (or already
        // discarded) room. Release its dedupe slot so the next loop iteration
        // can create a fresh room, then discard it.
        if (this.creating.get(docId) === inflight) this.creating.delete(docId);
        this.invalidateRoom(docId, room, WS_CLOSE.DOCUMENT_RESTORED, WS_CLOSE_REASON.STALE_EPOCH, {
          epochInvalidated: true,
        });
        continue;
      }

      const creation = this.createRoom(docId, targetEpoch);
      this.creating.set(docId, creation);
      let room: Room;
      try {
        room = await creation;
      } finally {
        if (this.creating.get(docId) === creation) this.creating.delete(docId);
      }

      // A restore control event may have arrived while this room was loading
      // from Postgres/S3. If so, discard it and load the newer epoch.
      const afterTarget = Math.max(expectedEpoch, this.announcedEpochs.get(docId) ?? 0);
      if (room.epoch < afterTarget) {
        this.invalidateRoom(docId, room, WS_CLOSE.DOCUMENT_RESTORED, WS_CLOSE_REASON.STALE_EPOCH, {
          epochInvalidated: true,
        });
        continue;
      }
      return room;
    }
    throw new RoomUnavailableError(docId, expectedEpoch);
  }

  private async createRoom(docId: string, epoch: number): Promise<Room> {
    const doc = new Y.Doc();
    let loaded: LoadedRoomState | null;
    try {
      loaded = await loadRoomState(this.pool, this.snapshotStore, docId, epoch, { doc });
    } catch (error) {
      doc.destroy();
      throw error;
    }
    if (!loaded) {
      doc.destroy();
      throw new RoomUnavailableError(docId, epoch);
    }

    // Loaded deltas are exactly compactedSeq+1 .. updateSeq (contiguous), and
    // loadRoomState applied all of them, so the contiguous watermark starts at
    // updateSeq (equivalent to calling markApplied for each loaded delta).
    const room = new Room({
      docId,
      epoch,
      doc: loaded.doc,
      host: this,
      initialCompactedSeq: loaded.compactedSeq,
      initialContiguousSeq: loaded.updateSeq,
    });
    this.rooms.set(docId, room);
    return room;
  }

  /**
   * Remove `room` from the map (if it is still the current room) and tear it
   * down: close every socket with code/reason, drain persistence, destructure
   * awareness/doc.
   */
  invalidateRoom(
    docId: string,
    room: Room,
    code: number,
    reason: string,
    options: RoomDestroyOptions = {},
  ): void {
    if (this.rooms.get(docId) === room) {
      this.rooms.delete(docId);
    }
    const teardown = room.destroy(code, reason, options);
    this.pendingTeardowns.add(teardown);
    teardown
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        this.pendingTeardowns.delete(teardown);
      });
  }

  /** Evict an empty room (called by the idle timer callback / unused creation). */
  evictIfIdle(docId: string, room: Room): void {
    if (this.rooms.get(docId) !== room) return;
    if (room.connectionCount > 0) return;
    this.invalidateRoom(docId, room, WS_CLOSE.GOING_AWAY, WS_CLOSE_REASON.ROOM_EVICTED);
  }

  /** Invalidate every room (server shutdown). */
  closeAll(code: number, reason: string): void {
    for (const [docId, room] of Array.from(this.rooms.entries())) {
      this.invalidateRoom(docId, room, code, reason);
    }
  }

  /** Invalidate any room that is still registered (safety net after closeAll). */
  evictAll(): void {
    for (const [docId, room] of Array.from(this.rooms.entries())) {
      this.invalidateRoom(docId, room, WS_CLOSE.GOING_AWAY, WS_CLOSE_REASON.ROOM_EVICTED);
    }
  }

  /**
   * Wait for every room's persistence queue and every pending teardown, at
   * most `timeoutMs` (shutdown must not hang on a dead database/Redis).
   */
  async flushAll(timeoutMs: number): Promise<void> {
    const waits: Promise<unknown>[] = [];
    for (const room of this.rooms.values()) {
      waits.push(room.persistence.flush());
    }
    for (const teardown of this.pendingTeardowns) {
      waits.push(teardown);
    }
    if (waits.length === 0) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(waits).then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // Redis Pub/Sub dispatch
  // ---------------------------------------------------------------------------

  /**
   * Apply an update published by another replica. The doc update listener
   * broadcasts to local sockets synchronously and skips persistence/publish
   * because the origin is REMOTE_ORIGIN; afterwards the seq is marked applied
   * so compaction tracking converges to the same contiguous watermark.
   */
  handleRemoteDocUpdate(docId: string, originId: string, seq: number, payload: Uint8Array): void {
    if (originId === this.instanceId) return; // echo prevention
    const room = this.rooms.get(docId);
    if (!room || room.isDestroyed) return;

    const t0 = performance.now();
    try {
      Y.applyUpdate(room.doc, payload, REMOTE_ORIGIN);
    } catch (error) {
      this.logger.error(
        `failed to apply remote update seq=${seq} for document ${docId} (origin ${originId})`,
        error,
      );
      return;
    }
    this.metrics.observeBroadcastLatency(performance.now() - t0);
    room.persistence.markApplied(seq);
  }

  /** Apply an awareness update published by another replica. */
  handleRemoteAwareness(docId: string, originId: string, payload: Uint8Array): void {
    if (originId === this.instanceId) return; // echo prevention
    const room = this.rooms.get(docId);
    if (!room || room.isDestroyed) return;
    try {
      room.applyRemoteAwareness(payload);
    } catch (error) {
      this.logger.warn(
        `failed to apply remote awareness for document ${docId} (origin ${originId})`,
        error,
      );
    }
  }

  /**
   * Control plane: `document-restored` events arrive after the REST API
   * committed a new epoch. Any room with a lower epoch is stale and is closed
   * with 4010 'document_restored' so clients reconnect and reload state.
   */
  handleControlEvent(event: DocumentControlEvent): void {
    if (event.type !== 'document-restored') return;
    const previous = this.announcedEpochs.get(event.docId) ?? 0;
    if (event.epoch > previous) this.announcedEpochs.set(event.docId, event.epoch);

    const room = this.rooms.get(event.docId);
    if (room && event.epoch > room.epoch) {
      this.invalidateRoom(
        event.docId,
        room,
        WS_CLOSE.DOCUMENT_RESTORED,
        WS_CLOSE_REASON.DOCUMENT_RESTORED,
        { epochInvalidated: true },
      );
    }
  }
}

/** Minimal logger used only if a manager is constructed without one. */
const consoleLoggerFallback: PersistenceLogger = {
  info: (message) => console.info(message),
  warn: (message, error) => (error === undefined ? console.warn(message) : console.warn(message, error)),
  error: (message, error) =>
    error === undefined ? console.error(message) : console.error(message, error),
};
