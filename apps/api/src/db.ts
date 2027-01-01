import pg from 'pg';

// bigint (OID 20) is used for snapshot byte sizes, update counters and seqs.
// All of these stay far below Number.MAX_SAFE_INTEGER, so expose them as numbers.
pg.types.setTypeParser(20, (value: string) => Number(value));

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Connection may already be gone; the original error is more useful.
    }
    throw error;
  } finally {
    client.release();
  }
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; constraint?: unknown };
  if (record.code !== '23505') return false;
  if (constraint !== undefined && record.constraint !== constraint) return false;
  return true;
}
