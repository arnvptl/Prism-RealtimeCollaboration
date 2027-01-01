import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Express } from 'express';
import request from 'supertest';
import type { Pool } from 'pg';
import {
  createS3SnapshotStore,
  snapshotS3Key,
  type DocumentRestoredEvent,
  type SnapshotStore,
} from '@collab/backend-core';
import type { AuthResponse, DocumentResponse } from '@collab/shared';
import { createApp } from '../../src/app';
import { loadConfig, type ApiConfig } from '../../src/config';
import { createPool } from '../../src/db';
import { runMigrations } from '../../src/migrate';
import type { ControlPublisher } from '../../src/services/restore';

export { createApp };

/** apps/api/migrations resolved from this file (test/integration/helpers.ts). */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

const DEFAULT_TEST_DATABASE_URL = 'postgres://collab:collab@localhost:5432/collab_test';
const TEST_JWT_SECRET = 'integration-test-secret-0123456789abcdef';

export interface TestHarness {
  pool: Pool;
  app: Express;
  config: ApiConfig;
  snapshotStore: SnapshotStore;
  /** Control events captured from the injected ControlPublisher. */
  events: DocumentRestoredEvent[];
  /** Wipe all domain tables between tests (migrations are kept). */
  reset(): Promise<void>;
  close(): Promise<void>;
}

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

export async function setupHarness(options?: { freshSchema?: boolean }): Promise<TestHarness> {
  const databaseUrl = resolveTestDatabaseUrl();
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: databaseUrl,
    JWT_SECRET: process.env.JWT_SECRET ?? TEST_JWT_SECRET,
    JWT_ISSUER: process.env.JWT_ISSUER ?? 'collab-editor',
    JWT_AUDIENCE: process.env.JWT_AUDIENCE ?? 'collab-api',
    // Pinned so the CORS assertions do not depend on a developer's ambient env.
    CORS_ORIGIN: 'http://localhost:5173,http://localhost:8080',
    MIGRATIONS_DIR,
  });
  const pool = createPool(databaseUrl);

  if (options?.freshSchema !== false) {
    // Start every integration file from an empty schema so migrations are
    // always exercised end-to-end.
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
  }
  await runMigrations(pool, MIGRATIONS_DIR);

  const snapshotStore = createS3SnapshotStore(config.s3);
  await snapshotStore.ensureBucket();

  const events: DocumentRestoredEvent[] = [];
  const controlPublisher: ControlPublisher = {
    async publishDocumentRestored(event: DocumentRestoredEvent): Promise<void> {
      events.push(event);
    },
  };

  const app = createApp({ pool, config, snapshotStore, controlPublisher });

  return {
    pool,
    app,
    config,
    snapshotStore,
    events,
    async reset(): Promise<void> {
      events.length = 0;
      await pool.query(
        `TRUNCATE TABLE document_updates, snapshots, document_permissions, documents, users
         RESTART IDENTITY CASCADE`,
      );
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

export interface TestUser {
  id: string;
  email: string;
  displayName: string;
  password: string;
  token: string;
}

let userCounter = 0;

export async function registerUser(
  harness: TestHarness,
  overrides: Partial<{ email: string; password: string; displayName: string }> = {},
): Promise<TestUser> {
  userCounter += 1;
  const email =
    overrides.email ?? `user-${userCounter}-${Date.now()}@example.com`;
  const password = overrides.password ?? 'integration-password-123';
  const displayName = overrides.displayName ?? `User ${userCounter}`;

  const response = await request(harness.app)
    .post('/api/auth/register')
    .send({ email, password, displayName })
    .expect(201);
  const body = response.body as AuthResponse;
  return {
    id: body.user.id,
    email: body.user.email,
    displayName: body.user.displayName,
    password,
    token: body.token,
  };
}

export function auth(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

export async function createDocument(
  harness: TestHarness,
  token: string,
  title = 'Integration test document',
): Promise<{ id: string; title: string; ownerId: string }> {
  const response = await request(harness.app)
    .post('/api/documents')
    .set(auth(token))
    .send({ title })
    .expect(201);
  const body = response.body as DocumentResponse;
  return { id: body.document.id, title: body.document.title, ownerId: body.document.ownerId };
}

export async function shareDocument(
  harness: TestHarness,
  ownerToken: string,
  docId: string,
  email: string,
  role: 'editor' | 'viewer',
): Promise<void> {
  await request(harness.app)
    .post(`/api/documents/${docId}/permissions`)
    .set(auth(ownerToken))
    .send({ email, role })
    .expect(200);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface PutSnapshotOptions {
  docId: string;
  version: number;
  bytes: Uint8Array;
  epoch?: number;
  updateCount?: number;
  stateVector?: Buffer | null;
  createdBy?: string | null;
  restoredFrom?: string | null;
}

/**
 * Insert a snapshot directly (simulating what a WS gateway compaction would
 * have written) and upload its bytes to S3/MinIO under the canonical key.
 */
export async function putSnapshot(
  harness: TestHarness,
  options: PutSnapshotOptions,
): Promise<{ id: string; s3Key: string; sha256: string }> {
  const epoch = options.epoch ?? 0;
  const s3Key = snapshotS3Key(options.docId, options.version);
  await harness.snapshotStore.put(s3Key, options.bytes);
  const sha256 = sha256Hex(options.bytes);
  const result = await harness.pool.query<{ id: string }>(
    `INSERT INTO snapshots
       (document_id, version, epoch, s3_key, byte_size, update_count, state_vector,
        content_sha256, created_by, restored_from)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      options.docId,
      options.version,
      epoch,
      s3Key,
      options.bytes.byteLength,
      options.updateCount ?? 0,
      options.stateVector ?? null,
      sha256,
      options.createdBy ?? null,
      options.restoredFrom ?? null,
    ],
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error('INSERT INTO snapshots returned no id');
  return { id, s3Key, sha256 };
}

export interface SnapshotDbRow {
  id: string;
  document_id: string;
  version: number;
  epoch: number;
  s3_key: string;
  byte_size: number;
  update_count: number;
  content_sha256: string;
  created_by: string | null;
  restored_from: string | null;
  created_at: Date;
}

export async function listSnapshotsRows(
  harness: TestHarness,
  docId: string,
): Promise<SnapshotDbRow[]> {
  const result = await harness.pool.query<SnapshotDbRow>(
    `SELECT id, document_id, version, epoch, s3_key, byte_size, update_count,
            content_sha256, created_by, restored_from, created_at
       FROM snapshots WHERE document_id = $1 ORDER BY version ASC`,
    [docId],
  );
  return result.rows;
}

export async function getDocumentRow(harness: TestHarness, docId: string) {
  const result = await harness.pool.query<{
    epoch: number;
    update_seq: number;
    compacted_seq: number;
  }>('SELECT epoch, update_seq, compacted_seq FROM documents WHERE id = $1', [docId]);
  const row = result.rows[0];
  if (!row) throw new Error(`Document ${docId} not found`);
  return row;
}
