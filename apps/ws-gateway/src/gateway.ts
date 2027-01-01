import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import pg from 'pg';
import type { Pool as PgPool } from 'pg';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';
import { jwtVerify } from 'jose';
import { createClient } from 'redis';
import type { Registry } from 'prom-client';
import { WS_CLOSE, WS_CLOSE_REASON, canWrite, isRole, type Role } from '@collab/shared';
import {
  REDIS_CONTROL_CHANNEL_PATTERN,
  REDIS_CONTROL_CHANNEL_PREFIX,
  REDIS_DOC_CHANNEL_PATTERN,
  createS3SnapshotStore,
  decodePubSubMessage,
  docChannel,
  encodeAwarenessMessage,
  encodeDocUpdateMessage,
  parseControlEvent,
  parseDocChannel,
  type SnapshotStore,
} from '@collab/backend-core';
import type { GatewayConfig } from './config';
import { createMetrics, type ConnectionRejectionReason, type GatewayMetrics } from './metrics';
import { parseDocIdFromPath } from './path';
import { defaultPersistenceLogger, type PersistenceLogger } from './persistence';
import { TokenBucket } from './rate-limit';
import type { ConnectionState, Room } from './room';
import { RoomManager, RoomUnavailableError } from './rooms';

const { Pool } = pg;

type RedisClient = ReturnType<typeof createClient>;

export interface GatewayDeps {
  snapshotStore?: SnapshotStore;
  pool?: PgPool;
}

export interface Gateway {
  readonly registry: Registry;
  readonly roomManager: RoomManager;
  readonly port: number | null;
  start(): Promise<{ port: number }>;
  stop(): Promise<void>;
}

type PermissionRow = { epoch: number; role: string };

interface ConnectionContext {
  ws: WebSocket;
  req: IncomingMessage;
  docId: string;
  closed: boolean;
  room: Room | null;
  connState: ConnectionState | null;
  /** Binary frames that arrived before the room join completed. */
  earlyMessages: Buffer[];
  earlyBytes: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EARLY_MESSAGES = 512;
const BUCKET_RETRY_ATTEMPTS = 20;
const BUCKET_RETRY_DELAY_MS = 250;
const STOP_FLUSH_TIMEOUT_MS = 5000;
const STOP_TEARDOWN_TIMEOUT_MS = 1000;

const PERMISSION_QUERY_SQL = `
  SELECT d.epoch, p.role
    FROM documents d
    JOIN document_permissions p ON p.document_id = d.id AND p.user_id = $2
   WHERE d.id = $1
`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

async function closeRedisClient(client: RedisClient): Promise<void> {
  try {
    if (client.isOpen) await client.quit();
  } catch {
    try {
      // `disconnect` is deprecated in redis v6 but still present; it is the
      // documented fallback for a client whose connection is already broken.
      await client.disconnect();
    } catch {
      // Already closed.
    }
  }
}

async function ensureBucketWithRetry(
  snapshotStore: SnapshotStore,
  logger: PersistenceLogger,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= BUCKET_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await snapshotStore.ensureBucket();
      return;
    } catch (error) {
      lastError = error;
      if (attempt < BUCKET_RETRY_ATTEMPTS) {
        logger.warn(
          `snapshot bucket check failed (attempt ${attempt}/${BUCKET_RETRY_ATTEMPTS}); retrying in ${BUCKET_RETRY_DELAY_MS}ms`,
          error,
        );
        await sleep(BUCKET_RETRY_DELAY_MS);
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Unable to ensure the snapshot bucket: ${String(lastError)}`);
}

/**
 * Stateless WebSocket gateway replica.
 *
 * Local responsibilities: JWT auth, per-document authorization, rate limiting,
 * y-websocket/y-protocols sync and awareness for locally attached clients,
 * durable delta appends + snapshot compaction, and Redis Pub/Sub fan-out to
 * the other replicas.
 */
export class GatewayServer implements Gateway {
  readonly registry: Registry;
  readonly metrics: GatewayMetrics;
  readonly roomManager: RoomManager;

  private readonly config: GatewayConfig;
  private readonly logger: PersistenceLogger;
  private readonly pool: PgPool;
  private readonly ownsPool: boolean;
  private readonly snapshotStore: SnapshotStore;
  private readonly jwtKey: Uint8Array;
  private readonly httpServer: Server;
  private readonly wss: WebSocketServer;
  private readonly sockets = new Set<WebSocket>();

  private publisher: RedisClient | null = null;
  private subscriber: RedisClient | null = null;
  private portValue: number | null = null;
  private started = false;
  private listening = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  constructor(config: GatewayConfig, deps: GatewayDeps = {}) {
    this.config = config;
    this.logger = defaultPersistenceLogger;
    this.metrics = createMetrics();
    this.registry = this.metrics.registry;

    this.ownsPool = deps.pool === undefined;
    this.pool = deps.pool ?? new Pool({ connectionString: config.databaseUrl });
    // Idle-client errors are emitted on the pool; without a listener they
    // would crash the process.
    this.pool.on('error', (error: Error) => {
      this.logger.error('PostgreSQL pool error', error);
    });

    this.snapshotStore = deps.snapshotStore ?? createS3SnapshotStore(config.s3);
    this.jwtKey = new TextEncoder().encode(config.jwtSecret);

    this.roomManager = new RoomManager({
      pool: this.pool,
      snapshotStore: this.snapshotStore,
      metrics: this.metrics,
      logger: this.logger,
      instanceId: config.instanceId,
      snapshotUpdateThreshold: config.snapshotUpdateThreshold,
      snapshotIdleMs: config.snapshotIdleMs,
      publishDocUpdate: (docId, seq, update) => this.publishDocUpdate(docId, seq, update),
      publishAwareness: (docId, awarenessUpdate) => this.publishAwareness(docId, awarenessUpdate),
    });

    this.httpServer = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.httpServer.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
    this.httpServer.on('clientError', (_error, socket) => {
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      }
    });

    this.wss = new WebSocketServer({ noServer: true, maxPayload: config.maxPayloadBytes });
    this.wss.on('error', (error: Error) => {
      this.logger.error('WebSocketServer error', error);
    });
  }

  get port(): number | null {
    return this.portValue;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<{ port: number }> {
    if (this.started) throw new Error('Gateway has already been started');
    if (this.stopping || this.stopPromise) throw new Error('Gateway has already been stopped');

    // Object storage may still be starting when the gateway boots.
    await ensureBucketWithRetry(this.snapshotStore, this.logger);

    const publisher = createClient({ url: this.config.redisUrl });
    const subscriber = createClient({ url: this.config.redisUrl });
    publisher.on('error', (error: unknown) => {
      this.logger.error('Redis publisher error', error);
    });
    subscriber.on('error', (error: unknown) => {
      this.logger.error('Redis subscriber error', error);
    });

    try {
      await publisher.connect();
      await subscriber.connect();
      // Subscribe before accepting any client so no restore/update event that
      // commits after this point can be missed.
      await subscriber.pSubscribe(REDIS_DOC_CHANNEL_PATTERN, this.handleRedisMessage);
      await subscriber.pSubscribe(REDIS_CONTROL_CHANNEL_PATTERN, this.handleRedisMessage);
    } catch (error) {
      await closeRedisClient(subscriber);
      await closeRedisClient(publisher);
      throw error;
    }
    this.publisher = publisher;
    this.subscriber = subscriber;

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          this.httpServer.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          this.httpServer.off('error', onError);
          resolve();
        };
        this.httpServer.once('error', onError);
        this.httpServer.once('listening', onListening);
        this.httpServer.listen(this.config.port, this.config.host);
      });
    } catch (error) {
      this.publisher = null;
      this.subscriber = null;
      await closeRedisClient(subscriber);
      await closeRedisClient(publisher);
      throw error;
    }

    const address = this.httpServer.address();
    if (address === null || typeof address === 'string') {
      throw new Error('HTTP server did not bind to a TCP port');
    }
    this.portValue = address.port;
    this.started = true;
    this.listening = true;
    return { port: address.port };
  }

  stop(): Promise<void> {
    if (!this.stopPromise) {
      this.stopPromise = this.doStop();
    }
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    this.stopping = true;

    // 1. Close every room's sockets with 1001 and disarm timers.
    this.roomManager.closeAll(WS_CLOSE.GOING_AWAY, WS_CLOSE_REASON.SERVER_SHUTDOWN);
    // 2. Drain persistence queues (bounded so shutdown cannot hang forever).
    await this.roomManager.flushAll(STOP_FLUSH_TIMEOUT_MS);
    // 3. Evict rooms that may have raced into existence during steps 1-2.
    this.roomManager.evictAll();
    await this.roomManager.flushAll(STOP_TEARDOWN_TIMEOUT_MS);

    // 4. Force-close sockets that did not finish the close handshake.
    for (const ws of Array.from(this.sockets)) {
      try {
        ws.terminate();
      } catch {
        // Already gone.
      }
    }
    this.sockets.clear();
    // A connection that was mid-load during step 1 may have discarded its
    // room without joining; wait (bounded) for those teardowns as well.
    await this.roomManager.flushAll(STOP_TEARDOWN_TIMEOUT_MS);

    // 5. Stop accepting connections. `wss.close` waits for every tracked
    // client to emit 'close', so bound the wait to stay shutdown-safe.
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(done, STOP_TEARDOWN_TIMEOUT_MS);
      timer.unref?.();
      this.wss.close(() => {
        done();
      });
    });
    if (this.listening) {
      this.listening = false;
      await new Promise<void>((resolve) => {
        this.httpServer.close(() => {
          resolve();
        });
        this.httpServer.closeAllConnections();
      });
    }

    // 6. Close Redis clients (subscriber first so no new work arrives).
    const subscriber = this.subscriber;
    const publisher = this.publisher;
    this.subscriber = null;
    this.publisher = null;
    if (subscriber) await closeRedisClient(subscriber);
    if (publisher) await closeRedisClient(publisher);

    // 7. Only end a pool this gateway owns; injected pools belong to the caller.
    if (this.ownsPool) {
      try {
        await this.pool.end();
      } catch (error) {
        this.logger.warn('Failed to close PostgreSQL pool', error);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // HTTP endpoints
  // ---------------------------------------------------------------------------

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (method === 'GET' && url.pathname === '/healthz') {
        this.sendJson(res, 200, { status: 'ok', instanceId: this.config.instanceId });
        return;
      }
      if (method === 'GET' && url.pathname === '/readyz') {
        const ready = await this.checkReady();
        if (ready) this.sendJson(res, 200, { status: 'ready' });
        else this.sendJson(res, 503, { status: 'not_ready' });
        return;
      }
      if (method === 'GET' && url.pathname === '/metrics') {
        const body = await this.registry.metrics();
        res.writeHead(200, { 'Content-Type': this.registry.contentType });
        res.end(body);
        return;
      }
      this.sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      this.logger.error('HTTP request handling failed', error);
      if (!res.headersSent) this.sendJson(res, 500, { error: 'internal_error' });
      else res.end();
    }
  }

  private async checkReady(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      const publisher = this.publisher;
      if (!publisher || !publisher.isReady) return false;
      const pong = await publisher.ping();
      return pong === 'PONG';
    } catch {
      return false;
    }
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
    });
    res.end(payload);
  }

  // ---------------------------------------------------------------------------
  // WebSocket upgrade + connection setup
  // ---------------------------------------------------------------------------

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const reject = (statusLine: string): void => {
      try {
        socket.write(`${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      } catch {
        // Socket already gone.
      }
      socket.destroy();
    };

    if (this.stopping || this.stopPromise) {
      reject('HTTP/1.1 503 Service Unavailable');
      return;
    }

    const docId = parseDocIdFromPath(req.url);
    if (docId === null) {
      this.metrics.recordRejected('invalid_path');
      reject('HTTP/1.1 404 Not Found');
      return;
    }

    // The handshake completes BEFORE authentication so that auth failures are
    // observable by clients as WebSocket close codes 4001/4003.
    const onSocketError = (error: Error): void => {
      this.logger.warn('WebSocket upgrade socket error', error);
    };
    socket.on('error', onSocketError);
    try {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        socket.off('error', onSocketError);
        this.handleConnection(ws, req, docId);
      });
    } catch (error) {
      socket.off('error', onSocketError);
      this.logger.warn('WebSocket upgrade failed', error);
      reject('HTTP/1.1 500 Internal Server Error');
    }
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage, docId: string): void {
    const ctx: ConnectionContext = {
      ws,
      req,
      docId,
      closed: false,
      room: null,
      connState: null,
      earlyMessages: [],
      earlyBytes: 0,
    };
    this.sockets.add(ws);

    // Attach the message listener immediately; auth/join is async, so frames
    // that arrive meanwhile are buffered and replayed in order once ready.
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (ctx.closed) return;
      if (!isBinary) {
        // All protocol frames are binary; ignore text frames.
        this.metrics.recordMessage('non_binary');
        return;
      }
      const frame = rawDataToBuffer(data);

      if (ctx.room && ctx.connState) {
        if (ctx.connState.ready) ctx.room.handleMessage(ws, frame);
        else ctx.connState.pendingMessages.push(frame);
        return;
      }

      ctx.earlyMessages.push(frame);
      ctx.earlyBytes += frame.length;
      if (
        ctx.earlyMessages.length > MAX_EARLY_MESSAGES ||
        ctx.earlyBytes > this.config.maxPayloadBytes * 2
      ) {
        // Bound pre-auth buffering; mirrors the per-connection rate limit.
        ctx.earlyMessages.length = 0;
        ctx.earlyBytes = 0;
        this.metrics.recordRejected('rate_limited');
        this.safeClose(ws, WS_CLOSE.RATE_LIMITED, WS_CLOSE_REASON.RATE_LIMITED);
      }
    });

    ws.on('close', () => {
      ctx.closed = true;
      this.sockets.delete(ws);
      const room = ctx.room;
      ctx.room = null;
      ctx.connState = null;
      ctx.earlyMessages.length = 0;
      ctx.earlyBytes = 0;
      if (room) {
        // Idempotent; decrements the active gauge exactly once.
        room.leave(ws);
      }
    });

    ws.on('error', (error: Error) => {
      this.logger.warn(`WebSocket error for document ${docId}`, error);
    });

    void this.completeConnection(ctx).catch((error: unknown) => {
      this.logger.error(`connection setup failed for document ${docId}`, error);
      this.metrics.recordRejected('internal_error');
      this.safeClose(ws, WS_CLOSE.INTERNAL_ERROR, 'internal_error');
    });
  }

  private async completeConnection(ctx: ConnectionContext): Promise<void> {
    const { ws, req, docId } = ctx;

    // --- 1. JWT verification (4001 on any failure) ---------------------------
    const url = new URL(req.url ?? '/', 'http://localhost');
    const token = url.searchParams.get('token');
    if (token === null || token.length === 0) {
      this.rejectConnection(ws, WS_CLOSE.UNAUTHORIZED, WS_CLOSE_REASON.INVALID_TOKEN);
      return;
    }

    let userId: string;
    try {
      const { payload } = await jwtVerify(token, this.jwtKey, {
        issuer: this.config.jwtIssuer,
        audience: this.config.jwtAudience,
        algorithms: ['HS256'],
      });
      userId = typeof payload.sub === 'string' ? payload.sub : '';
    } catch {
      this.rejectConnection(ws, WS_CLOSE.UNAUTHORIZED, WS_CLOSE_REASON.INVALID_TOKEN);
      return;
    }
    if (!UUID_PATTERN.test(userId)) {
      this.rejectConnection(ws, WS_CLOSE.UNAUTHORIZED, WS_CLOSE_REASON.INVALID_TOKEN);
      return;
    }
    if (ctx.closed || this.stopping || ws.readyState !== WebSocket.OPEN) return;

    // --- 2. Document id + permission lookup (4003 when unauthorized) ----------
    if (!UUID_PATTERN.test(docId)) {
      this.metrics.recordRejected('forbidden');
      this.safeClose(ws, WS_CLOSE.FORBIDDEN, WS_CLOSE_REASON.FORBIDDEN);
      return;
    }

    let permission: PermissionRow | undefined;
    try {
      const result = await this.pool.query<PermissionRow>(PERMISSION_QUERY_SQL, [docId, userId]);
      permission = result.rows[0];
    } catch (error) {
      this.logger.error(`permission lookup failed for document ${docId}`, error);
      this.metrics.recordRejected('internal_error');
      this.safeClose(ws, WS_CLOSE.INTERNAL_ERROR, 'internal_error');
      return;
    }
    if (ctx.closed || this.stopping || ws.readyState !== WebSocket.OPEN) return;
    if (!permission || !isRole(permission.role)) {
      this.metrics.recordRejected('forbidden');
      this.safeClose(ws, WS_CLOSE.FORBIDDEN, WS_CLOSE_REASON.FORBIDDEN);
      return;
    }

    const role: Role = permission.role;
    const epoch = Number(permission.epoch);

    // --- 3. Load (or reuse) the room for this epoch ---------------------------
    let room: Room;
    try {
      room = await this.roomManager.getOrCreate(docId, epoch);
    } catch (error) {
      if (ctx.closed || this.stopping) return;
      if (error instanceof RoomUnavailableError) {
        this.metrics.recordRejected('forbidden');
        this.safeClose(ws, WS_CLOSE.FORBIDDEN, WS_CLOSE_REASON.FORBIDDEN);
        return;
      }
      this.logger.error(`failed to open room for document ${docId}`, error);
      this.metrics.recordRejected('internal_error');
      this.safeClose(ws, WS_CLOSE.INTERNAL_ERROR, 'internal_error');
      return;
    }

    if (ctx.closed || this.stopping || ws.readyState !== WebSocket.OPEN) {
      // The client vanished (or shutdown began) while the room was loading.
      // Never join; evict the room if nobody else is using it.
      this.roomManager.evictIfIdle(docId, room);
      return;
    }

    // --- 4. Synchronous join: register, send sync step 1, replay buffered ----
    const bucket = new TokenBucket(this.config.rateLimitBurst, this.config.rateLimitPerSec);
    const pending = ctx.earlyMessages.splice(0);
    ctx.earlyBytes = 0;
    const connState = room.join(ws, {
      userId,
      role,
      canWrite: canWrite(role),
      bucket,
      pendingMessages: pending,
    });
    ctx.room = room;
    ctx.connState = connState;
    room.setReady(ws);
  }

  private rejectConnection(ws: WebSocket, code: number, reason: string): void {
    const rejection: ConnectionRejectionReason =
      code === WS_CLOSE.UNAUTHORIZED
        ? 'invalid_token'
        : code === WS_CLOSE.FORBIDDEN
          ? 'forbidden'
          : 'internal_error';
    this.metrics.recordRejected(rejection);
    this.safeClose(ws, code, reason);
  }

  private safeClose(ws: WebSocket, code: number, reason: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.close(code, reason);
    } catch (error) {
      this.logger.warn('failed to close WebSocket', error);
      try {
        ws.terminate();
      } catch {
        // Already gone.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Redis Pub/Sub: publish (local -> others) and receive (others -> local)
  // ---------------------------------------------------------------------------

  private async publishDocUpdate(docId: string, seq: number, update: Uint8Array): Promise<void> {
    const publisher = this.publisher;
    if (!publisher || !publisher.isReady) {
      throw new Error('Redis publisher is not ready');
    }
    await publisher.publish(
      docChannel(docId),
      encodeDocUpdateMessage(this.config.instanceId, seq, update),
    );
  }

  private publishAwareness(docId: string, awarenessUpdate: Uint8Array): void {
    const publisher = this.publisher;
    if (!publisher || !publisher.isReady || this.stopping) return;
    publisher
      .publish(docChannel(docId), encodeAwarenessMessage(this.config.instanceId, awarenessUpdate))
      .catch((error: unknown) => {
        if (!this.stopping) {
          this.logger.error(`failed to publish awareness for document ${docId}`, error);
        }
      });
  }

  /**
   * node-redis pattern listener. Signature is `(message, channel)`; both are
   * decoded as strings by default but Buffers are accepted defensively.
   */
  private readonly handleRedisMessage = (message: string | Buffer, channel: string | Buffer): void => {
    if (this.stopping) return;
    const channelName = typeof channel === 'string' ? channel : channel.toString('utf8');

    if (channelName.startsWith(REDIS_CONTROL_CHANNEL_PREFIX)) {
      const event = parseControlEvent(message);
      if (event !== null) this.roomManager.handleControlEvent(event);
      return;
    }

    const docId = parseDocChannel(channelName);
    if (docId === null) return;
    const decoded = decodePubSubMessage(message);
    if (decoded === null) return;
    // Echo prevention: never process our own publications (tagged with the
    // 36-char instance id). The room manager double-checks this as well.
    if (decoded.originId === this.config.instanceId) return;

    if (decoded.kind === 'doc-update') {
      this.roomManager.handleRemoteDocUpdate(docId, decoded.originId, decoded.seq, decoded.payload);
    } else {
      this.roomManager.handleRemoteAwareness(docId, decoded.originId, decoded.payload);
    }
  };
}

/** Create a gateway instance. Call `start()` to bind Postgres/Redis/S3 and listen. */
export function createGateway(config: GatewayConfig, deps: GatewayDeps = {}): Gateway {
  return new GatewayServer(config, deps);
}
