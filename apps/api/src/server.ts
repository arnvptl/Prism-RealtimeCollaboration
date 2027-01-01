import { createS3SnapshotStore } from '@collab/backend-core';
import { createApp } from './app';
import { loadConfig } from './config';
import { createPool } from './db';
import { runMigrations } from './migrate';
import { createRedisControlPublisher } from './redis';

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

  const migrations = await runMigrations(pool, config.migrationsDir ?? undefined);
  console.log(
    `[api] migrations: applied ${migrations.applied.length}, already applied ${migrations.skipped.length}`,
  );

  const snapshotStore = createS3SnapshotStore(config.s3);
  try {
    await snapshotStore.ensureBucket();
  } catch (error) {
    // Auth/documents still work without object storage; restore will report
    // 502 snapshot_unavailable until S3/MinIO is reachable and the bucket exists.
    console.warn('[api] warning: could not ensure snapshot bucket at startup:', error);
  }

  const controlPublisher = createRedisControlPublisher(config.redisUrl);
  const app = createApp({ pool, config, snapshotStore, controlPublisher });

  const server = app.listen(config.port, config.host, () => {
    console.log(`[api] listening on http://${config.host}:${config.port}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[api] ${signal} received, shutting down`);
    const forceExit = setTimeout(() => process.exit(1), 10_000);
    forceExit.unref();
    server.close((closeError) => {
      void (async () => {
        try {
          await controlPublisher.close();
          await pool.end();
        } catch (error) {
          console.error('[api] error during shutdown:', error);
        } finally {
          process.exit(closeError ? 1 : 0);
        }
      })();
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error('[api] fatal startup error:', error);
  process.exit(1);
});
