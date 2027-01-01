import type { Pool } from 'pg';
import type { AuthUser } from '@collab/shared';

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  created_at: Date;
  updated_at: Date;
}

export function toAuthUser(
  row: Pick<UserRow, 'id' | 'email' | 'display_name' | 'created_at'>,
): AuthUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    createdAt: row.created_at.toISOString(),
  };
}

const USER_COLUMNS = 'id, email, display_name, password_hash, created_at, updated_at';

export async function findUserByEmail(pool: Pool, email: string): Promise<UserRow | null> {
  const result = await pool.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE email = $1`, [
    email,
  ]);
  return result.rows[0] ?? null;
}

export async function findUserById(pool: Pool, id: string): Promise<UserRow | null> {
  const result = await pool.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [id]);
  return result.rows[0] ?? null;
}

export async function insertUser(
  pool: Pool,
  input: { email: string; displayName: string; passwordHash: string },
): Promise<UserRow> {
  const result = await pool.query<UserRow>(
    `INSERT INTO users (email, display_name, password_hash)
     VALUES ($1, $2, $3)
     RETURNING ${USER_COLUMNS}`,
    [input.email, input.displayName, input.passwordHash],
  );
  const row = result.rows[0];
  if (!row) throw new Error('INSERT INTO users returned no row');
  return row;
}
