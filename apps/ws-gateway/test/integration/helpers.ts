/**
 * Integration test harness for the WebSocket gateway.
 *
 * Requires real backing services (see ./README.md):
 *   - PostgreSQL with the schema from apps/api/migrations (migrated here)
 *   - Redis 7 (Pub/Sub)
 *   - S3-compatible object storage (MinIO) for snapshot blobs
 *
 * Environment resolution:
 *   TEST_DATABASE_URL ?? DATABASE_URL ?? postgres://collab:collab@localhost:5432/collab_test
 *   REDIS_URL                                       ?? redis://localhost:6379
 *   S3_ENDPOINT / S3_REGION / S3_ACCESS_KEY / S3_SECRET_KEY / S3_BUCKET / S3_FORCE_PATH_STYLE
 *                                                   (defaults in @collab/backend-core loadS3Config)
 *
 * Safety: the resolved database name MUST end with `_test`; the harness
 * truncates domain tables between tests and refuses to run against anything
 * else.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Pool as PgPool } from 'pg';
import { SignJWT } from 'jose';
import { createClient } from 'redis';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { WS_MESSAGE, type GrantableRole } from '@collab/shared';
import {
  APPEND_DELTA_SQL,
  DOC_ADVISORY_LOCK_SQL,
  createS3SnapshotStore,
  docControlChannel,
  encodeControlEvent,
  loadS3Config,
  snapshotS3Key,
  type DocumentRestoredEvent,
  type S3Config,
  type SnapshotStore,
} from '@collab/backend-core';
import { loadGatewayConfig, type GatewayConfig } from '../../src/config';
import { createGateway, type Gateway } from '../../src/gateway';

export type { DocumentRestoredEvent };

const { Pool } = pg;

/** Shared Y.Text key used by the crdt-core package and the web client. */
export const TEXT_KEY = 'content';

export const TEST_JWT_SECRET = 'integration-test-secret-0123456789abcdef';
export const TEST_JWT_ISSUER = 'collab-editor';
export const TEST_JWT_AUDIENCE = 'collab-api';

export const DEFAULT_TEST_DATABASE_URL = 'postgres://collab:collab@localhost:5432/collab_test';
export const DEFAULT_REDIS_URL = 'redis://localhost:6379';

/** apps/api/migrations resolved from this file (apps/ws-gateway/test/integration/helpers.ts). */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../../api/migrations/', import.meta.url));

const MIGRATION_LOCK_NAME = 'collab_schema_migrations';
const MIGRATION_FILE_PATTERN = /^\d+_[A-Za-z0-9_-]+\.sql$/;

// ---------------------------------------------------------------------------
// Small generic helpers
// ---------------------------------------------------------------------------

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function first<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('Expected at least one row');
  return row;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function frameEquals(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Poll `check` until it returns a truthy value (or throw after `timeoutMs`).
 * Keeps integration assertions independent of exact async timing.
 */
export async function waitFor<T>(
  check: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  label: string,
  timeoutMs = 10_000,
  intervalMs = 15,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await check();
      lastError = undefined;
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const suffix = lastError === undefined ? '' : ` (last error: ${String(lastError)})`;
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
    }
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------------------
// Database name guard + migrations (mirrors apps/api/src/migrate.ts)
// ---------------------------------------------------------------------------

/** Refuse to run destructive tests against a non-test database. */
export function assertTestDatabase(databaseUrl: string): void {
  let dbName: string;
  try {
    const parsed = new URL(databaseUrl);
    dbName = parsed.pathname.replace(/^\//, '');
  } catch {
    throw new Error(`Invalid DATABASE_URL for integration tests: ${databaseUrl}`);
  }
  if (!dbName.endsWith('_test')) {
    throw new Error(
      `Refusing to run destructive integration tests against "${dbName}": database name must end with "_test"`,
    );
  }
}

export function resolveTestDatabaseUrl(): string {
  const url =
    process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
  assertTestDatabase(url);
  return url;
}

export function resolveTestRedisUrl(): string {
  const raw = process.env.REDIS_URL?.trim();
  return raw !== undefined && raw !== '' ? raw : DEFAULT_REDIS_URL;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Apply pending `NNN_name.sql` migrations from apps/api/migrations with the
 * same bookkeeping table, checksums and session advisory lock as the API's
 * migration runner. That lets the gateway suite share `collab_test` with the
 * API integration suite without either dropping the other's data mid-run.
 */
export async function runMigrations(
  pool: PgPool,
  migrationsDir: string = MIGRATIONS_DIR,
): Promise<MigrationResult> {
  const files = (await readdir(migrationsDir))
    .filter((file) => MIGRATION_FILE_PATTERN.test(file))
    .sort();
  if (files.length === 0) {
    throw new Error(`No migration files found in ${migrationsDir}`);
  }

  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  let lockAcquired = false;
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [MIGRATION_LOCK_NAME]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const existing = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations',
    );
    const appliedChecksums = new Map(existing.rows.map((row) => [row.version, row.checksum]));

    for (const file of files) {
      const sql = await readFile(path.join(migrationsDir, file), 'utf8');
      const checksum = createHash('sha256').update(sql, 'utf8').digest('hex');
      const previousChecksum = appliedChecksums.get(file);

      if (previousChecksum !== undefined) {
        if (previousChecksum !== checksum) {
          throw new Error(
            `Migration ${file} was modified after it was applied (checksum mismatch)`,
          );
        }
        skipped.push(file);
        continue;
      }

      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
          file,
          checksum,
        ]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration ${file} failed: ${message}`, { cause: error });
      }
    }

    return { applied, skipped };
  } finally {
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_NAME]).catch(
        () => undefined,
      );
    }
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Harness: shared pool + S3 store + env template for gateways
// ---------------------------------------------------------------------------

export interface Harness {
  readonly databaseUrl: string;
  readonly redisUrl: string;
  /** Pool owned by the test suite (seeding, assertions, restore simulation). */
  readonly pool: PgPool;
  readonly s3: S3Config;
  /** Snapshot store pointing at the same bucket the gateways use. */
  readonly snapshotStore: SnapshotStore;
  /** Process env with pinned S3 settings; used as the base for gateway configs. */
  readonly baseEnv: NodeJS.ProcessEnv;
  /** Wipe all domain tables between tests (migrations are kept). */
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function setupHarness(): Promise<Harness> {
  const databaseUrl = resolveTestDatabaseUrl();
  const redisUrl = resolveTestRedisUrl();

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  // A dropped idle client emits 'error' on the pool; without a listener that
  // would crash the test worker.
  pool.on('error', (error: Error) => {
    console.error('[ws-gateway integration] PostgreSQL pool error', error);
  });

  try {
    await runMigrations(pool);

    const s3 = loadS3Config(process.env);
    const snapshotStore = createS3SnapshotStore(s3);
    await snapshotStore.ensureBucket();

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      // Keep the gateways pointed at the exact same bucket the harness uses.
      S3_ENDPOINT: s3.endpoint,
      S3_REGION: s3.region,
      S3_ACCESS_KEY: s3.accessKey,
      S3_SECRET_KEY: s3.secretKey,
      S3_BUCKET: s3.bucket,
      S3_FORCE_PATH_STYLE: s3.forcePathStyle ? 'true' : 'false',
    };

    return {
      databaseUrl,
      redisUrl,
      pool,
      s3,
      snapshotStore,
      baseEnv,
      async reset(): Promise<void> {
        await pool.query(
          `TRUNCATE TABLE document_updates, snapshots, document_permissions, documents, users
           RESTART IDENTITY CASCADE`,
        );
      },
      async close(): Promise<void> {
        await pool.end();
      },
    };
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Seeding + direct SQL helpers
// ---------------------------------------------------------------------------

export interface SeededUser {
  id: string;
  email: string;
  displayName: string;
}

let userSequence = 0;

export async function createUser(
  harness: Harness,
  options: { displayName?: string } = {},
): Promise<SeededUser> {
  userSequence += 1;
  const email = `user-${userSequence}-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = options.displayName ?? `User ${userSequence}`;
  const result = await harness.pool.query<{ id: string; email: string; display_name: string }>(
    `INSERT INTO users (email, display_name, password_hash)
     VALUES ($1, $2, $3)
     RETURNING id, email, display_name`,
    [email, displayName, 'integration-test-password-hash'],
  );
  const row = first(result.rows);
  return { id: row.id, email: row.email, displayName: row.display_name };
}

export interface SeededDocument {
  id: string;
  title: string;
  ownerId: string;
  epoch: number;
}

/** Insert a document row; the DB trigger adds the owner permission row. */
export async function createDocument(
  harness: Harness,
  ownerId: string,
  title = 'Integration test document',
): Promise<SeededDocument> {
  const result = await harness.pool.query<{
    id: string;
    title: string;
    owner_id: string;
    epoch: number;
  }>(
    `INSERT INTO documents (title, owner_id)
     VALUES ($1, $2)
     RETURNING id, title, owner_id, epoch`,
    [title, ownerId],
  );
  const row = first(result.rows);
  return { id: row.id, title: row.title, ownerId: row.owner_id, epoch: row.epoch };
}

export async function grantRole(
  harness: Harness,
  params: { docId: string; userId: string; role: GrantableRole; grantedBy?: string },
): Promise<void> {
  await harness.pool.query(
    `INSERT INTO document_permissions (document_id, user_id, role, granted_by)
     VALUES ($1, $2, $3, $4)`,
    [params.docId, params.userId, params.role, params.grantedBy ?? null],
  );
}

// ---------------------------------------------------------------------------
// JWT signing (HS256, same claims the API issues)
// ---------------------------------------------------------------------------

export interface TokenOptions {
  secret?: string;
  issuer?: string;
  audience?: string;
  /** Overrides the `sub` claim (defaults to the user id). */
  subject?: string;
  /** Unix seconds; defaults to one hour from now. */
  expiresAt?: number;
}

export async function signTestToken(userId: string, options: TokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const secret = new TextEncoder().encode(options.secret ?? TEST_JWT_SECRET);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(options.subject ?? userId)
    .setIssuer(options.issuer ?? TEST_JWT_ISSUER)
    .setAudience(options.audience ?? TEST_JWT_AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(options.expiresAt ?? now + 3600)
    .sign(secret);
}

// ---------------------------------------------------------------------------
// Gateway lifecycle
// ---------------------------------------------------------------------------

export interface RunningGateway {
  readonly gateway: Gateway;
  readonly config: GatewayConfig;
  readonly port: number;
  readonly httpBaseUrl: string;
  /** `ws://127.0.0.1:<port>` (append `/ws/{docId}?token=...`). */
  readonly wsBaseUrl: string;
}

/**
 * Build a gateway config from the harness env plus deterministic defaults and
 * start a real gateway (Postgres pool, Redis pub/sub subscriber + publisher,
 * S3 bucket check, HTTP + WebSocket listener on an ephemeral port).
 *
 * `overrides` are applied last; `undefined` removes a variable.
 */
export async function startGateway(
  harness: Harness,
  overrides: Record<string, string | undefined> = {},
): Promise<RunningGateway> {
  const env: NodeJS.ProcessEnv = {
    ...harness.baseEnv,
    DATABASE_URL: harness.databaseUrl,
    REDIS_URL: harness.redisUrl,
    JWT_SECRET: TEST_JWT_SECRET,
    JWT_ISSUER: TEST_JWT_ISSUER,
    JWT_AUDIENCE: TEST_JWT_AUDIENCE,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    INSTANCE_ID: randomUUID(),
    SNAPSHOT_UPDATE_THRESHOLD: '1000',
    SNAPSHOT_IDLE_MS: '60000',
    WS_RATE_LIMIT_PER_SEC: '100',
    WS_RATE_LIMIT_BURST: '100',
    WS_MAX_PAYLOAD_BYTES: '1048576',
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  const config = loadGatewayConfig(env);
  const gateway = createGateway(config);
  let port: number;
  try {
    ({ port } = await gateway.start());
  } catch (error) {
    // `start()` does not end the pool it owns on failure; stop() releases it.
    await gateway.stop().catch(() => undefined);
    throw error;
  }

  return {
    gateway,
    config,
    port,
    httpBaseUrl: `http://127.0.0.1:${port}`,
    wsBaseUrl: `ws://127.0.0.1:${port}`,
  };
}

/** `/ws/{docId}?token=...` URL. Pass `null` for a missing token. */
export function documentWsUrl(
  gateway: RunningGateway,
  docId: string,
  token: string | null,
): string {
  const base = `${gateway.wsBaseUrl}/ws/${encodeURIComponent(docId)}`;
  return token === null ? base : `${base}?token=${encodeURIComponent(token)}`;
}

// ---------------------------------------------------------------------------
// Database state assertions
// ---------------------------------------------------------------------------

export interface DocumentCounters {
  epoch: number;
  updateSeq: number;
  compactedSeq: number;
}

export async function getDocumentCounters(
  harness: Harness,
  docId: string,
): Promise<DocumentCounters> {
  const result = await harness.pool.query<{
    epoch: number;
    update_seq: string;
    compacted_seq: string;
  }>('SELECT epoch, update_seq, compacted_seq FROM documents WHERE id = $1', [docId]);
  const row = first(result.rows);
  return {
    epoch: Number(row.epoch),
    updateSeq: Number(row.update_seq),
    compactedSeq: Number(row.compacted_seq),
  };
}

// `type` (not `interface`) so it satisfies pg's `QueryResultRow` index signature.
export type SnapshotDbRow = {
  id: string;
  document_id: string;
  version: number;
  epoch: number;
  s3_key: string;
  /** bigint → string with pg's default parser. */
  byte_size: string;
  update_count: number;
  state_vector: Buffer | null;
  content_sha256: string;
  created_by: string | null;
  restored_from: string | null;
};

export async function listSnapshotRows(
  harness: Harness,
  docId: string,
): Promise<SnapshotDbRow[]> {
  const result = await harness.pool.query<SnapshotDbRow>(
    `SELECT id, document_id, version, epoch, s3_key, byte_size, update_count,
            state_vector, content_sha256, created_by, restored_from
       FROM snapshots
      WHERE document_id = $1
      ORDER BY version ASC`,
    [docId],
  );
  return result.rows;
}

export type DocumentUpdateRow = {
  epoch: number;
  /** bigint → string with pg's default parser. */
  seq: string;
  update_data: Buffer;
};

export async function listDocumentUpdates(
  harness: Harness,
  docId: string,
): Promise<DocumentUpdateRow[]> {
  const result = await harness.pool.query<DocumentUpdateRow>(
    `SELECT epoch, seq, update_data
       FROM document_updates
      WHERE document_id = $1
      ORDER BY epoch ASC, seq ASC`,
    [docId],
  );
  return result.rows;
}

/**
 * Run the shared APPEND_DELTA_SQL directly with an arbitrary epoch. Returns
 * the assigned seq, or null when the epoch fence rejected the write (zero
 * rows updated because the document's epoch moved on).
 */
export async function tryAppendDelta(
  harness: Harness,
  docId: string,
  epoch: number,
  compressedUpdate: Uint8Array,
): Promise<number | null> {
  const result = await harness.pool.query<{ seq: string }>(APPEND_DELTA_SQL, [
    docId,
    epoch,
    Buffer.from(compressedUpdate),
  ]);
  const row = result.rows[0];
  return row === undefined ? null : Number(row.seq);
}

// ---------------------------------------------------------------------------
// Restore simulation (mirrors apps/api/src/services/restore.ts)
// ---------------------------------------------------------------------------

export interface RestoreOutcome {
  newVersion: number;
  newEpoch: number;
  snapshotId: string;
  event: DocumentRestoredEvent;
}

/**
 * Replicate the durable part of the REST API's restore transaction:
 * verify + copy the historical snapshot into a new version/epoch, reset the
 * document counters, drop every delta, commit. The returned event is meant to
 * be published on `doc-ctrl:{docId}` (see publishControlEvent).
 */
export async function simulateRestore(
  harness: Harness,
  params: { docId: string; version: number; userId: string },
): Promise<RestoreOutcome> {
  const { docId, version, userId } = params;
  const client = await harness.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(DOC_ADVISORY_LOCK_SQL, [docId]);

    const docResult = await client.query<{ epoch: number }>(
      'SELECT epoch FROM documents WHERE id = $1 FOR UPDATE',
      [docId],
    );
    const doc = first(docResult.rows);

    const targetResult = await client.query<{
      id: string;
      s3_key: string;
      content_sha256: string;
      state_vector: Buffer | null;
    }>(
      `SELECT id, s3_key, content_sha256, state_vector
         FROM snapshots
        WHERE document_id = $1 AND version = $2`,
      [docId, version],
    );
    const target = first(targetResult.rows);

    const bytes = await harness.snapshotStore.get(target.s3_key);
    const checksum = sha256Hex(bytes);
    if (checksum !== target.content_sha256) {
      throw new Error(`Snapshot v${version} failed SHA-256 verification`);
    }

    const maxResult = await client.query<{ max_version: number }>(
      'SELECT COALESCE(MAX(version), 0)::int AS max_version FROM snapshots WHERE document_id = $1',
      [docId],
    );
    const newVersion = first(maxResult.rows).max_version + 1;
    const newEpoch = Number(doc.epoch) + 1;
    const newKey = snapshotS3Key(docId, newVersion);

    await harness.snapshotStore.put(newKey, bytes);

    const insertResult = await client.query<{ id: string }>(
      `INSERT INTO snapshots
         (document_id, version, epoch, s3_key, byte_size, update_count, state_vector,
          content_sha256, created_by, restored_from)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8, $9)
       RETURNING id`,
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
    const snapshotId = first(insertResult.rows).id;

    await client.query(
      'UPDATE documents SET epoch = $2, update_seq = 0, compacted_seq = 0 WHERE id = $1',
      [docId, newEpoch],
    );
    await client.query('DELETE FROM document_updates WHERE document_id = $1', [docId]);
    await client.query('COMMIT');

    return {
      newVersion,
      newEpoch,
      snapshotId,
      event: {
        type: 'document-restored',
        docId,
        epoch: newEpoch,
        snapshotVersion: newVersion,
        restoredFromVersion: version,
        restoredBy: userId,
      },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Publish a raw Redis Pub/Sub message (e.g. a control event) with a short-lived client. */
export async function publishToChannel(
  harness: Harness,
  channel: string,
  payload: string,
): Promise<void> {
  const client = createClient({ url: harness.redisUrl });
  client.on('error', (error: unknown) => {
    console.error('[ws-gateway integration] Redis publish client error', error);
  });
  await client.connect();
  try {
    await client.publish(channel, payload);
  } finally {
    await client.quit();
  }
}

/** Publish a `document-restored` control event exactly like the API's Redis publisher. */
export async function publishRestoreEvent(
  harness: Harness,
  docId: string,
  event: DocumentRestoredEvent,
): Promise<void> {
  await publishToChannel(harness, docControlChannel(docId), encodeControlEvent(event));
}

// ---------------------------------------------------------------------------
// WebSocket test client (real socket + Yjs doc + awareness, y-websocket style)
// ---------------------------------------------------------------------------

export interface ClientCloseInfo {
  code: number;
  reason: string;
}

const REMOTE_TRANSACTION_ORIGIN: unique symbol = Symbol('integration-test.remote-transaction');
const REMOTE_AWARENESS_ORIGIN: unique symbol = Symbol('integration-test.remote-awareness');

interface AwarenessChanges {
  added: number[];
  updated: number[];
  removed: number[];
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Uint8Array.from(Buffer.concat(data));
  if (Buffer.isBuffer(data)) return Uint8Array.from(data);
  return new Uint8Array(data.slice(0));
}

function syncStep1Frame(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
  syncProtocol.writeSyncStep1(encoder, doc);
  return encoding.toUint8Array(encoder);
}

function syncUpdateFrame(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

function awarenessFrame(payload: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE.AWARENESS);
  encoding.writeVarUint8Array(encoder, payload);
  return encoding.toUint8Array(encoder);
}

export function queryAwarenessFrame(): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, WS_MESSAGE.QUERY_AWARENESS);
  return encoding.toUint8Array(encoder);
}

/**
 * A minimal browser-like collaborator:
 * - owns a `Y.Doc` (shared text key `content`) and a `y-protocols` Awareness,
 * - performs the y-websocket sync handshake (SyncStep1 on open, replies to
 *   SyncStep1 with SyncStep2, applies step2/updates),
 * - sends its local doc updates as `[SYNC][update]` frames and its local
 *   awareness changes as `[AWARENESS][payload]` frames,
 * - records every incoming binary frame and resolves `closed` with the
 *   server's close code + reason.
 */
export class TestClient {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly frames: Uint8Array[] = [];
  readonly opened: Promise<void>;
  readonly closed: Promise<ClientCloseInfo>;

  private readonly ws: WebSocket;
  private disposed = false;

  constructor(url: string) {
    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.doc.on('update', this.onDocUpdate);
    this.awareness.on('update', this.onAwarenessUpdate);

    this.ws = new WebSocket(url);

    this.closed = new Promise<ClientCloseInfo>((resolve) => {
      this.ws.on('close', (code: number, reason: Buffer) => {
        resolve({ code, reason: reason.toString('utf8') });
      });
    });

    this.opened = new Promise<void>((resolve, reject) => {
      let settled = false;
      this.ws.on('open', () => {
        settled = true;
        this.sendFrame(syncStep1Frame(this.doc));
        this.sendFrame(queryAwarenessFrame());
        resolve();
      });
      this.ws.on('error', (error: Error) => {
        // Keep a listener attached for the whole lifetime so late socket
        // errors never become unhandled 'error' events.
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
    });
    // Callers that only await `closed` (auth rejection tests) must not trigger
    // unhandled-rejection warnings if the handshake itself fails.
    this.opened.catch(() => undefined);

    this.ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) return;
      const frame = rawDataToUint8Array(data);
      this.frames.push(frame);
      this.handleFrame(frame);
    });
  }

  /** Current text of the shared document. */
  getText(): string {
    return this.doc.getText(TEXT_KEY).toString();
  }

  /** Apply a local edit; the resulting Yjs update is sent to the gateway. */
  edit(mutate: (doc: Y.Doc) => void): void {
    this.doc.transact(() => {
      mutate(this.doc);
    });
  }

  /** Send any raw frame (binary Uint8Array or text string for negative tests). */
  sendRaw(data: Uint8Array | string): void {
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('TestClient socket is not open');
    }
    this.ws.send(data, { binary: typeof data !== 'string' });
  }

  sendFrame(data: Uint8Array): void {
    if (this.disposed || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(data, { binary: true });
  }

  async waitForText(expected: string, timeoutMs = 5_000): Promise<void> {
    await waitFor(
      () => (this.getText() === expected ? true : null),
      `text ${JSON.stringify(expected)} (currently ${JSON.stringify(this.getText())})`,
      timeoutMs,
    );
  }

  async waitForFrame(
    predicate: (frame: Uint8Array) => boolean,
    label: string,
    timeoutMs = 5_000,
  ): Promise<Uint8Array> {
    return waitFor(() => this.frames.find(predicate), label, timeoutMs);
  }

  /**
   * Close the socket and release the client's doc + awareness interval.
   * Idempotent. Waits (bounded) for the socket close event so the server sees
   * the disconnect before the next step.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    this.doc.off('update', this.onDocUpdate);
    this.awareness.off('update', this.onAwarenessUpdate);
    try {
      this.awareness.destroy();
    } catch {
      // Best effort; the interval is cleared by destroy().
    }
    try {
      this.doc.destroy();
    } catch {
      // Already destroyed.
    }

    if (
      this.ws.readyState === WebSocket.OPEN ||
      this.ws.readyState === WebSocket.CONNECTING
    ) {
      try {
        this.ws.terminate();
      } catch {
        // Already gone.
      }
    }
    await Promise.race([
      this.closed.then(
        () => undefined,
        () => undefined,
      ),
      sleep(1_000),
    ]);
  }

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (this.disposed || origin === REMOTE_TRANSACTION_ORIGIN) return;
    this.sendFrame(syncUpdateFrame(update));
  };

  private readonly onAwarenessUpdate = (changes: AwarenessChanges, origin: unknown): void => {
    if (this.disposed || origin === REMOTE_AWARENESS_ORIGIN) return;
    const changed = [...changes.added, ...changes.updated, ...changes.removed];
    if (changed.length === 0) return;
    const payload = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed);
    this.sendFrame(awarenessFrame(payload));
  };

  private handleFrame(frame: Uint8Array): void {
    const decoder = decoding.createDecoder(frame);
    let messageType: number;
    try {
      messageType = decoding.readVarUint(decoder);
    } catch {
      return;
    }

    if (messageType === WS_MESSAGE.SYNC) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, WS_MESSAGE.SYNC);
      try {
        syncProtocol.readSyncMessage(
          decoder,
          encoder,
          this.doc,
          REMOTE_TRANSACTION_ORIGIN,
          (error: Error) => {
            console.warn('[ws-gateway integration] client rejected a sync message', error);
          },
        );
      } catch (error) {
        console.warn('[ws-gateway integration] client could not decode a sync frame', error);
        return;
      }
      // readSyncMessage fills the encoder with [SYNC][step2] only when it
      // received a SyncStep1; otherwise only the type byte was written.
      if (encoding.length(encoder) > 1) {
        this.sendFrame(encoding.toUint8Array(encoder));
      }
      return;
    }

    if (messageType === WS_MESSAGE.AWARENESS) {
      try {
        awarenessProtocol.applyAwarenessUpdate(
          this.awareness,
          decoding.readVarUint8Array(decoder),
          REMOTE_AWARENESS_ORIGIN,
        );
      } catch (error) {
        console.warn('[ws-gateway integration] client could not decode an awareness frame', error);
      }
    }
  }
}
