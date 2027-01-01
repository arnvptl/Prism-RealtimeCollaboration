import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Pool } from 'pg';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { WS_CLOSE, WS_CLOSE_REASON, WS_MESSAGE, type Role } from '@collab/shared';
import type { SnapshotStore } from '@collab/backend-core';
import type { GatewayMetrics } from './metrics';
import { RoomPersistence, type PersistenceLogger } from './persistence';
import type { TokenBucket } from './rate-limit';

/**
 * Transaction origin used when applying an update that arrived through Redis
 * Pub/Sub. Updates originating from REMOTE_ORIGIN are already sequenced and
 * persisted by the publishing replica, so this replica only fans them out
 * locally and never re-persists or re-publishes them (echo prevention).
 */
export const REMOTE_ORIGIN: unique symbol = Symbol('ws-gateway.remote-origin');

/** Collaboration surface a Room needs from the gateway / room manager. */
export interface RoomHost {
  readonly pool: Pool;
  readonly snapshotStore: SnapshotStore;
  readonly metrics: GatewayMetrics;
  readonly logger: PersistenceLogger;
  readonly snapshotUpdateThreshold: number;
  readonly snapshotIdleMs: number;
  /** Publish a persisted doc update to `doc:{docId}`. Rejects on publish failure. */
  publishDocUpdate(docId: string, seq: number, update: Uint8Array): Promise<void>;
  /** Fire-and-forget publish of an awareness update to `doc:{docId}`. */
  publishAwareness(docId: string, awarenessUpdate: Uint8Array): void;
  /** Idle timer fired (after compaction); evict the room when it has no connections. */
  onRoomIdle(room: Room): void;
  /** Postgres reported this room's epoch is stale (restore/delete); invalidate it. */
  onRoomStale(room: Room): void;
  /** A durable append failed permanently; close connections with 1011 and invalidate. */
  onRoomFailure(room: Room): void;
}

export interface ConnectionState {
  /** Unique id for this connection (diagnostics). */
  id: string;
  userId: string;
  role: Role;
  canWrite: boolean;
  /** Awareness client ids this connection has published (removed on disconnect). */
  controlledAwarenessIds: Set<number>;
  /** Per-connection token bucket (messages per second). */
  bucket: TokenBucket;
  /** False until the room has finished its synchronous join handshake. */
  ready: boolean;
  /** Binary frames received before `ready`; replayed in order by `setReady`. */
  pendingMessages: Buffer[];
}

export interface RoomJoinOptions {
  userId: string;
  role: Role;
  canWrite: boolean;
  bucket: TokenBucket;
  /** Frames received before join completed; replayed once the connection is ready. */
  pendingMessages?: Buffer[];
}

export interface RoomCreateOptions {
  docId: string;
  epoch: number;
  doc: Y.Doc;
  host: RoomHost;
  /** DB `compacted_seq` read during load. */
  initialCompactedSeq: number;
  /** DB `update_seq` read during load (loaded deltas are contiguous and applied). */
  initialContiguousSeq: number;
}

export interface RoomDestroyOptions {
  /**
   * True when the room is being discarded because the document epoch moved on
   * (restore). Pending appends that resolve afterwards must not markApplied or
   * publish under the old epoch.
   */
  epochInvalidated?: boolean;
}

/**
 * In-memory collaboration room for one document at one epoch on this replica.
 */
export class Room {
  readonly docId: string;
  readonly epoch: number;
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly persistence: RoomPersistence;
  readonly conns = new Map<WebSocket, ConnectionState>();

  private readonly host: RoomHost;
  private destroyed = false;
  private epochInvalidated = false;
  private teardown: Promise<void> | null = null;

  constructor(options: RoomCreateOptions) {
    this.docId = options.docId;
    this.epoch = options.epoch;
    this.doc = options.doc;
    this.host = options.host;

    this.awareness = new awarenessProtocol.Awareness(this.doc);
    // The gateway is not a user: never advertise a server-side awareness state.
    // (Awareness sets a default local state in its constructor, so clear it.)
    this.awareness.setLocalState(null);

    this.persistence = new RoomPersistence({
      pool: this.host.pool,
      snapshotStore: this.host.snapshotStore,
      docId: this.docId,
      epoch: this.epoch,
      doc: this.doc,
      initialCompactedSeq: options.initialCompactedSeq,
      initialContiguousSeq: options.initialContiguousSeq,
      snapshotUpdateThreshold: this.host.snapshotUpdateThreshold,
      snapshotIdleMs: this.host.snapshotIdleMs,
      logger: this.host.logger,
      metrics: this.host.metrics,
      onIdle: () => {
        this.host.onRoomIdle(this);
      },
      onStale: () => {
        this.host.onRoomStale(this);
      },
    });

    this.doc.on('update', this.handleDocUpdate);
    this.awareness.on('update', this.handleAwarenessUpdate);
  }

  get connectionCount(): number {
    return this.conns.size;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  // ---------------------------------------------------------------------------
  // Membership
  // ---------------------------------------------------------------------------

  /**
   * Register a connection synchronously (no awaits): add to the room, bump the
   * active gauge, send the initial sync step and the current awareness state.
   * Buffered pre-join frames are stored on the connection and replayed by
   * `setReady`.
   */
  join(ws: WebSocket, options: RoomJoinOptions): ConnectionState {
    const conn: ConnectionState = {
      id: randomUUID(),
      userId: options.userId,
      role: options.role,
      canWrite: options.canWrite,
      controlledAwarenessIds: new Set<number>(),
      bucket: options.bucket,
      ready: false,
      pendingMessages: options.pendingMessages ? [...options.pendingMessages] : [],
    };

    this.conns.set(ws, conn);
    this.host.metrics.connectionOpened();
    // A non-empty room keeps resetting its idle countdown on activity.
    this.persistence.resumeIdleResets();

    // Server-initiated sync step 1: share the server's state vector.
    const syncEncoder = encoding.createEncoder();
    encoding.writeVarUint(syncEncoder, WS_MESSAGE.SYNC);
    syncProtocol.writeSyncStep1(syncEncoder, this.doc);
    this.send(ws, encoding.toUint8Array(syncEncoder));

    // Current awareness states of the room (if anyone is present).
    const awarenessIds = Array.from(this.awareness.getStates().keys());
    if (awarenessIds.length > 0) {
      this.send(ws, encodeAwarenessFrame(this.awareness, awarenessIds));
    }

    return conn;
  }

  /** Mark a joined connection ready and replay frames that arrived before/during join. */
  setReady(ws: WebSocket): void {
    const conn = this.conns.get(ws);
    if (!conn || conn.ready) return;
    conn.ready = true;
    while (conn.pendingMessages.length > 0 && this.conns.get(ws) === conn) {
      const frame = conn.pendingMessages.shift();
      if (frame === undefined) break;
      this.processMessage(ws, conn, frame);
    }
  }

  /**
   * Remove a connection: drop it from the room, decrement the active gauge
   * exactly once, remove the awareness states it controlled (which publishes
   * the removal), and arm the idle timer when the room becomes empty.
   * Safe to call on destroyed rooms and idempotent.
   */
  leave(ws: WebSocket): void {
    const conn = this.conns.get(ws);
    if (!conn) return;
    this.conns.delete(ws);
    this.host.metrics.connectionClosed();

    if (conn.controlledAwarenessIds.size > 0) {
      const ids = Array.from(conn.controlledAwarenessIds);
      conn.controlledAwarenessIds.clear();
      if (!this.destroyed) {
        try {
          // origin null => not a local connection and not REMOTE_ORIGIN, so the
          // removal is broadcast and published to other replicas.
          awarenessProtocol.removeAwarenessStates(this.awareness, ids, null);
        } catch (error) {
          this.host.logger.warn(
            `failed to remove awareness states for a closed connection in ${this.docId}`,
            error,
          );
        }
      }
    }

    if (this.conns.size === 0 && !this.destroyed) {
      // Empty room: let the running idle timer complete (do not reset on
      // unrelated activity) so the room can compact and be evicted.
      this.persistence.ensureIdleTimer();
    }
  }

  // ---------------------------------------------------------------------------
  // Inbound frames
  // ---------------------------------------------------------------------------

  /** Entry point for binary frames from the gateway. Buffers until the conn is ready. */
  handleMessage(ws: WebSocket, data: Buffer): void {
    const conn = this.conns.get(ws);
    if (!conn) return;
    if (!conn.ready) {
      conn.pendingMessages.push(data);
      return;
    }
    this.processMessage(ws, conn, data);
  }

  private processMessage(ws: WebSocket, conn: ConnectionState, data: Buffer): void {
    if (this.conns.get(ws) !== conn) return;
    if (ws.readyState !== WebSocket.OPEN) return;

    // Per-connection rate limit (token bucket). One bucket per socket; a
    // rejected frame closes the connection with 1008.
    if (!conn.bucket.tryConsume()) {
      this.host.metrics.recordRejected('rate_limited');
      this.closeSocket(ws, WS_CLOSE.RATE_LIMITED, WS_CLOSE_REASON.RATE_LIMITED);
      return;
    }

    if (data.length === 0) return;

    let messageType: number;
    let decoder: decoding.Decoder;
    try {
      decoder = decoding.createDecoder(data);
      messageType = decoding.readVarUint(decoder);
    } catch (error) {
      this.host.logger.warn(`ignoring undecodable frame in document ${this.docId}`, error);
      return;
    }

    try {
      switch (messageType) {
        case WS_MESSAGE.SYNC:
          this.handleSyncMessage(ws, conn, data, decoder);
          break;
        case WS_MESSAGE.AWARENESS:
          this.host.metrics.recordMessage('awareness');
          // Viewers may publish presence: awareness never touches the Y.Doc.
          awarenessProtocol.applyAwarenessUpdate(
            this.awareness,
            decoding.readVarUint8Array(decoder),
            ws,
          );
          break;
        case WS_MESSAGE.QUERY_AWARENESS:
          this.host.metrics.recordMessage('query_awareness');
          this.send(
            ws,
            encodeAwarenessFrame(this.awareness, Array.from(this.awareness.getStates().keys())),
          );
          break;
        case WS_MESSAGE.PING:
          this.host.metrics.recordMessage('ping');
          // Echo the exact frame bytes back (k6 RTT benchmark relies on this).
          this.send(ws, data);
          break;
        default:
          this.host.metrics.recordMessage('unknown');
          break;
      }
    } catch (error) {
      // Malformed y-protocols payloads (truncated varints, bad JSON, ...) must
      // never crash the gateway or tear down the room.
      this.host.logger.warn(
        `ignoring malformed frame (type ${messageType}) in document ${this.docId}`,
        error,
      );
    }
  }

  private handleSyncMessage(
    ws: WebSocket,
    conn: ConnectionState,
    data: Buffer,
    decoderAfterType: decoding.Decoder,
  ): void {
    this.host.metrics.recordMessage('sync');
    if (!decoding.hasContent(decoderAfterType)) return;
    const syncType = decoding.readVarUint(decoderAfterType);

    if (syncType === syncProtocol.messageYjsSyncStep1) {
      // SyncStep1 carries the client's state vector. Any member (including a
      // viewer) may ask for the missing state; reply with SyncStep2 only to
      // this connection.
      const stateVector = decoding.readVarUint8Array(decoderAfterType);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
      syncProtocol.writeSyncStep2(encoder, this.doc, stateVector);
      this.send(ws, encoding.toUint8Array(encoder));
      return;
    }

    if (syncType !== syncProtocol.messageYjsSyncStep2 && syncType !== syncProtocol.messageYjsUpdate) {
      return; // Unknown sync subtype: ignore.
    }

    if (!conn.canWrite) {
      // Read-only enforcement: viewer step2/update frames are dropped here,
      // before Yjs sees them, so they are never applied, broadcast or persisted.
      return;
    }

    // readSyncMessage reads the *sync subtype* itself, so it expects a decoder
    // positioned right after the outer WS_MESSAGE.SYNC byte (the same position
    // the y-websocket client passes). Rebuild that position from the raw frame.
    const syncDecoder = decoding.createDecoder(data);
    decoding.readVarUint(syncDecoder); // skip WS_MESSAGE.SYNC
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
    syncProtocol.readSyncMessage(syncDecoder, encoder, this.doc, ws, (error: Error) => {
      this.host.logger.warn(`Yjs rejected a sync message in document ${this.docId}`, error);
    });
    // Only SyncStep1 produces a reply; for step2/update the encoder holds just
    // the message type byte (length 1) and nothing is sent.
    if (encoding.length(encoder) > 1) {
      this.send(ws, encoding.toUint8Array(encoder));
    }
  }

  // ---------------------------------------------------------------------------
  // Yjs doc updates: broadcast, persist, publish
  // ---------------------------------------------------------------------------

  private readonly handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (this.destroyed) return;
    this.host.metrics.observeUpdateSize(update.length);

    // Local clients get the update immediately, before the DB round-trip.
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
    syncProtocol.writeUpdate(encoder, update);
    this.broadcast(encoding.toUint8Array(encoder));

    if (origin === REMOTE_ORIGIN) {
      // Applied from Redis: the originating replica already persisted and
      // sequenced it. Never re-persist and never re-publish (echo prevention).
      return;
    }

    this.persistence.noteActivity();

    const t0 = performance.now();
    this.persistence
      .enqueueAppend(update)
      .then((seq) => {
        if (seq === null) {
          // Epoch fence: zero rows were updated, so the document was restored
          // or deleted. This room is stale; discard it (connections get 4010).
          this.host.onRoomStale(this);
          return;
        }
        if (this.destroyed && this.epochInvalidated) {
          // A restore invalidated this room while the append was in flight.
          // Publishing now would leak an old-epoch update to new-epoch rooms.
          return;
        }
        // seq is durably stored (and its predecessors are in the queue ahead
        // of it), so marking it applied can advance the contiguous watermark.
        this.persistence.markApplied(seq);
        // Redis publish happens only after Postgres assigned the seq; this is
        // what makes seq a topological order other replicas can rely on.
        this.host.publishDocUpdate(this.docId, seq, update).catch((error: unknown) => {
          this.host.logger.error(
            `failed to publish doc update seq=${seq} for document ${this.docId}`,
            error,
          );
        });
        this.host.metrics.observeBroadcastLatency(performance.now() - t0);
      })
      .catch((error: unknown) => {
        this.host.logger.error(
          `failed to persist doc update for document ${this.docId} (epoch ${this.epoch})`,
          error,
        );
        this.host.onRoomFailure(this);
      });
  };

  // ---------------------------------------------------------------------------
  // Awareness: relay between local sockets and Redis
  // ---------------------------------------------------------------------------

  private readonly handleAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    const localConn = this.conns.get(origin as WebSocket);
    if (localConn) {
      for (const id of changes.added) localConn.controlledAwarenessIds.add(id);
      for (const id of changes.removed) localConn.controlledAwarenessIds.delete(id);
    }

    const changed = [...changes.added, ...changes.updated, ...changes.removed];
    if (changed.length === 0) return;

    const payload = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed);
    this.broadcast(encodeAwarenessFrameFromPayload(payload));

    // Never re-publish awareness that came from another replica (echo loop).
    if (origin !== REMOTE_ORIGIN) {
      this.host.publishAwareness(this.docId, payload);
    }
  };

  /** Apply an awareness update received from Redis (origin is REMOTE_ORIGIN). */
  applyRemoteAwareness(payload: Uint8Array): void {
    awarenessProtocol.applyAwarenessUpdate(this.awareness, payload, REMOTE_ORIGIN);
  }

  // ---------------------------------------------------------------------------
  // Sending and teardown
  // ---------------------------------------------------------------------------

  /** Send a binary frame to one socket if it is still open. */
  send(ws: WebSocket, data: Uint8Array): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(data);
    } catch (error) {
      this.host.logger.warn(`failed to send frame to a socket in document ${this.docId}`, error);
    }
  }

  /** Fan a binary frame out to every local connection. */
  broadcast(data: Uint8Array): void {
    for (const ws of this.conns.keys()) {
      this.send(ws, data);
    }
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.close(code, reason);
    } catch (error) {
      this.host.logger.warn(`failed to close socket in document ${this.docId}`, error);
      try {
        ws.terminate();
      } catch {
        // Socket already gone.
      }
    }
  }

  /**
   * Invalidate this room. The caller (RoomManager) must already have removed
   * it from the room map so no new connection or message can reach it.
   *
   * Order: stop timers -> close every connection -> wait for the persistence
   * queue to drain -> detach listeners -> destroy awareness and doc.
   * Idempotent; returns the teardown promise.
   */
  destroy(code: number, reason: string, options: RoomDestroyOptions = {}): Promise<void> {
    if (options.epochInvalidated) this.epochInvalidated = true;
    if (this.teardown) return this.teardown;

    this.destroyed = true;
    this.persistence.stop();

    // Clear the presence of every attached client while the awareness
    // listener is still attached, so other replicas drop their cursors even
    // if socket close events arrive after teardown.
    const controlledIds = new Set<number>();
    for (const conn of this.conns.values()) {
      for (const id of conn.controlledAwarenessIds) controlledIds.add(id);
      conn.controlledAwarenessIds.clear();
    }
    if (controlledIds.size > 0) {
      try {
        awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(controlledIds), null);
      } catch (error) {
        this.host.logger.warn(
          `failed to clear awareness states while closing document ${this.docId}`,
          error,
        );
      }
    }

    for (const ws of Array.from(this.conns.keys())) {
      this.closeSocket(ws, code, reason);
    }

    const finish = (): void => {
      // Detach our listeners first so destroying awareness/doc cannot trigger
      // broadcasts or Redis publishes.
      this.doc.off('update', this.handleDocUpdate);
      this.awareness.off('update', this.handleAwarenessUpdate);
      try {
        this.awareness.destroy();
      } catch (error) {
        this.host.logger.warn(`failed to destroy awareness for document ${this.docId}`, error);
      }
      this.doc.destroy();

      // Any connection whose close event has not been observed yet must still
      // release its gauge slot exactly once (leave() becomes a no-op after the
      // map entry is removed).
      for (const ws of Array.from(this.conns.keys())) {
        this.conns.delete(ws);
        this.host.metrics.connectionClosed();
      }
    };

    // The queue tail never rejects; the second callback is purely defensive.
    this.teardown = this.persistence.flush().then(finish, finish);
    return this.teardown;
  }
}

/** Build `[WS_MESSAGE.AWARENESS][varUint8Array(awareness update)]`. */
function encodeAwarenessFrameFromPayload(payload: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE.AWARENESS);
  encoding.writeVarUint8Array(encoder, payload);
  return encoding.toUint8Array(encoder);
}

function encodeAwarenessFrame(
  awareness: awarenessProtocol.Awareness,
  ids: number[],
): Uint8Array {
  return encodeAwarenessFrameFromPayload(awarenessProtocol.encodeAwarenessUpdate(awareness, ids));
}
