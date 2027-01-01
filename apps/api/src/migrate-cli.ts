import { loadConfig } from './config';
import { createPool } from './db';
import { runMigrations } from './migrate';

function loadDotEnvIfPresent(): void {
  try {
    process.loadEnvFile?.();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  try {
    const result = await runMigrations(pool, config.migrationsDir ?? undefined);
    console.log(
      `[migrate] applied: ${result.applied.length ? result.applied.join(', ') : 'none'}; already applied: ${result.skipped.length}`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('[migrate] failed:', error);
  process.exit(1);
});
