import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

const MIGRATION_LOCK_NAME = 'collab_schema_migrations';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Resolve the migrations directory.
 * - src/migrate.ts (tsx / vitest): ../migrations
 * - dist/server.js (tsup bundle):   ../migrations
 */
export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL('../migrations/', import.meta.url));
}

/**
 * Apply pending `NNN_name.sql` migrations in filename order.
 *
 * - Serialized across processes with a session advisory lock, so several API
 *   replicas can boot concurrently.
 * - Each migration runs inside its own transaction together with the
 *   schema_migrations bookkeeping row.
 * - Checksums make later edits to an applied migration a hard error.
 */
export async function runMigrations(
  pool: Pool,
  migrationsDir?: string,
): Promise<MigrationResult> {
  const dir = migrationsDir ?? defaultMigrationsDir();
  const files = (await readdir(dir)).filter((file) => /^\d+_[A-Za-z0-9_-]+\.sql$/.test(file)).sort();
  if (files.length === 0) {
    throw new Error(`No migration files found in ${dir}`);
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
      const sql = await readFile(path.join(dir, file), 'utf8');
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
