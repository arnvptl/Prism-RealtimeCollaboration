import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/migrate';
import { createPool } from '../../src/db';
import { MIGRATIONS_DIR, resolveTestDatabaseUrl } from './helpers';
import type { Pool } from 'pg';

let pool: Pool;

async function resetSchema(): Promise<void> {
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
}

beforeAll(async () => {
  pool = createPool(resolveTestDatabaseUrl());
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await resetSchema();
});

describe('migration runner', () => {
  it('applies every migration in order and records a sha256 checksum for each', async () => {
    const first = await runMigrations(pool, MIGRATIONS_DIR);
    expect(first.applied).toEqual(['001_init.sql', '002_ws_persistence.sql']);
    expect(first.skipped).toEqual([]);

    const rows = await pool.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version',
    );
    expect(rows.rows.map((row) => row.version)).toEqual(['001_init.sql', '002_ws_persistence.sql']);

    for (const row of rows.rows) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, row.version), 'utf8');
      const expected = createHash('sha256').update(sql, 'utf8').digest('hex');
      expect(row.checksum).toBe(expected);
    }
  });

  it('is idempotent: running again applies nothing and reports the files as skipped', async () => {
    await runMigrations(pool, MIGRATIONS_DIR);
    const second = await runMigrations(pool, MIGRATIONS_DIR);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(['001_init.sql', '002_ws_persistence.sql']);

    const count = await pool.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM schema_migrations',
    );
    expect(count.rows[0]?.count).toBe(2);
  });

  it('refuses to continue when an already-applied migration file was modified', async () => {
    await runMigrations(pool, MIGRATIONS_DIR);
    await pool.query("UPDATE schema_migrations SET checksum = 'tampered' WHERE version = '001_init.sql'");
    await expect(runMigrations(pool, MIGRATIONS_DIR)).rejects.toThrow(/was modified/);
  });

  it('create the full expected schema with tables, constraints and triggers', async () => {
    await runMigrations(pool, MIGRATIONS_DIR);

    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      'document_permissions',
      'document_updates',
      'documents',
      'schema_migrations',
      'snapshots',
      'users',
    ]);

    const columns = async (table: string): Promise<string[]> => {
      const res = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [table],
      );
      return res.rows.map((row) => row.column_name);
    };
    expect(await columns('documents')).toEqual([
      'id',
      'title',
      'owner_id',
      'epoch',
      'update_seq',
      'compacted_seq',
      'created_at',
      'updated_at',
    ]);
    expect(await columns('snapshots')).toEqual([
      'id',
      'document_id',
      'version',
      'epoch',
      's3_key',
      'byte_size',
      'update_count',
      'state_vector',
      'content_sha256',
      'created_by',
      'restored_from',
      'created_at',
    ]);
    expect(await columns('document_updates')).toEqual([
      'document_id',
      'epoch',
      'seq',
      'update_data',
      'created_at',
    ]);

    const triggers = await pool.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger
        WHERE NOT tgisinternal
          AND tgrelid IN ('documents'::regclass, 'users'::regclass)
        ORDER BY tgname`,
    );
    expect(triggers.rows.map((row) => row.tgname)).toEqual([
      'documents_add_owner_permission_trg',
      'documents_set_updated_at_trg',
      'users_set_updated_at_trg',
    ]);
  });
});

describe('database invariants', () => {
  beforeEach(async () => {
    await runMigrations(pool, MIGRATIONS_DIR);
  });

  async function insertUser(email = 'a@example.com'): Promise<string> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO users (email, display_name, password_hash)
       VALUES ($1, 'User', 'scrypt$16384$8$1$c2FsdA==$aGFzaA==') RETURNING id`,
      [email],
    );
    return res.rows[0]?.id as string;
  }

  it('requires lower-case unique emails and bounded display names', async () => {
    const id = await insertUser('lower@example.com');
    expect(id).toBeTruthy();

    await expect(insertUser('Upper@example.com')).rejects.toThrow(/users_email_lowercase_check/);
    await expect(insertUser('lower@example.com')).rejects.toThrow(/users_email_key/);
    await expect(
      pool.query(
        `INSERT INTO users (email, display_name, password_hash) VALUES ('x@example.com', '', 'h')`,
      ),
    ).rejects.toThrow(/users_display_name_length_check/);
  });

  it('auto-inserts exactly one owner permission row per document and enforces one owner', async () => {
    const owner = await insertUser('owner@example.com');
    const other = await insertUser('other@example.com');
    const doc = await pool.query<{ id: string }>(
      `INSERT INTO documents (title, owner_id) VALUES ('Doc', $1) RETURNING id`,
      [owner],
    );
    const docId = doc.rows[0]?.id as string;

    const perms = await pool.query<{ user_id: string; role: string; granted_by: string }>(
      'SELECT user_id, role, granted_by FROM document_permissions WHERE document_id = $1',
      [docId],
    );
    expect(perms.rows).toEqual([{ user_id: owner, role: 'owner', granted_by: owner }]);

    await expect(
      pool.query(
        `INSERT INTO document_permissions (document_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [docId, other],
      ),
    ).rejects.toThrow(/document_permissions_one_owner_idx/);

    await expect(
      pool.query(
        `INSERT INTO document_permissions (document_id, user_id, role) VALUES ($1, $2, 'admin')`,
        [docId, other],
      ),
    ).rejects.toThrow(/document_permissions_role_check/);
  });

  it('enforces seq bounds, compacted_seq <= update_seq, and snapshot checksum/version constraints', async () => {
    const owner = await insertUser('owner2@example.com');
    const doc = await pool.query<{ id: string }>(
      `INSERT INTO documents (title, owner_id) VALUES ('Doc', $1) RETURNING id`,
      [owner],
    );
    const docId = doc.rows[0]?.id as string;

    await expect(
      pool.query('UPDATE documents SET compacted_seq = 5, update_seq = 2 WHERE id = $1', [docId]),
    ).rejects.toThrow(/documents_compacted_seq_check/);
    await expect(pool.query('UPDATE documents SET epoch = -1 WHERE id = $1', [docId])).rejects.toThrow(
      /documents_epoch_check/,
    );

    await expect(
      pool.query(
        `INSERT INTO document_updates (document_id, epoch, seq, update_data) VALUES ($1, 0, 0, $2)`,
        [docId, Buffer.from('x')],
      ),
    ).rejects.toThrow(/document_updates_seq_check/);
    await expect(
      pool.query(
        `INSERT INTO document_updates (document_id, epoch, seq, update_data) VALUES ($1, 0, 1, $2)`,
        [docId, Buffer.alloc(0)],
      ),
    ).rejects.toThrow(/document_updates_payload_check/);

    const insertSnapshot = (version: number, sha: string, key = `documents/${docId}/snapshots/v${version}.bin`) =>
      pool.query(
        `INSERT INTO snapshots (document_id, version, epoch, s3_key, byte_size, update_count, content_sha256)
         VALUES ($1, $2, 0, $3, 10, 1, $4)`,
        [docId, version, key, sha],
      );

    await expect(insertSnapshot(1, 'not-a-sha')).rejects.toThrow(/snapshots_content_sha256_check/);
    await expect(insertSnapshot(0, 'a'.repeat(64))).rejects.toThrow(/snapshots_version_check/);
    await insertSnapshot(1, 'a'.repeat(64));
    await expect(insertSnapshot(1, 'b'.repeat(64), `documents/${docId}/snapshots/v1-other.bin`)).rejects.toThrow(
      /snapshots_document_version_key/,
    );
  });

  it('cascades deletes from users and documents', async () => {
    const owner = await insertUser('cascade@example.com');
    const doc = await pool.query<{ id: string }>(
      `INSERT INTO documents (title, owner_id) VALUES ('Cascade', $1) RETURNING id`,
      [owner],
    );
    const docId = doc.rows[0]?.id as string;
    await pool.query(
      'INSERT INTO document_updates (document_id, epoch, seq, update_data) VALUES ($1, 0, 1, $2)',
      [docId, Buffer.from('delta')],
    );

    await pool.query('DELETE FROM users WHERE id = $1', [owner]);
    const remainingDocs = await pool.query('SELECT 1 FROM documents WHERE id = $1', [docId]);
    expect(remainingDocs.rowCount).toBe(0);
    const remainingDeltas = await pool.query('SELECT 1 FROM document_updates WHERE document_id = $1', [docId]);
    expect(remainingDeltas.rowCount).toBe(0);
  });
});
