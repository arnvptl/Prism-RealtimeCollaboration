import { randomUUID } from 'node:crypto';
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  DEFAULT_SNAPSHOT_IDLE_MS,
  DEFAULT_SNAPSHOT_UPDATE_THRESHOLD,
  MIN_JWT_SECRET_LENGTH,
  WS_DEFAULT_MAX_PAYLOAD_BYTES,
  WS_DEFAULT_RATE_LIMIT_PER_SEC,
} from '@collab/shared';
import { INSTANCE_ID_LENGTH, loadS3Config, type S3Config } from '@collab/backend-core';

export type { S3Config };

export interface GatewayConfig {
  port: number;
  host: string;
  databaseUrl: string;
  redisUrl: string;
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  /** 36-character UUID identifying this replica in Redis Pub/Sub envelopes. */
  instanceId: string;
  s3: S3Config;
  /** Compact once this many contiguous updates are not yet covered by a snapshot. */
  snapshotUpdateThreshold: number;
  /** Compact (and allow room eviction) after this many ms without document activity. */
  snapshotIdleMs: number;
  rateLimitPerSec: number;
  rateLimitBurst: number;
  maxPayloadBytes: number;
  nodeEnv: string;
}

const DEFAULT_PORT = 4001;
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_REDIS_URL = 'redis://localhost:6379';
const DEFAULT_NODE_ENV = 'development';

function parseIntegerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer (got ${JSON.stringify(raw)})`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer (got ${JSON.stringify(raw)})`);
  }
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max} (got ${value})`);
  }
  return value;
}

function parseRedisUrl(env: NodeJS.ProcessEnv): string {
  const raw = env.REDIS_URL?.trim();
  const value = raw !== undefined && raw !== '' ? raw : DEFAULT_REDIS_URL;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`REDIS_URL must be a valid URL (got ${JSON.stringify(value)})`);
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`REDIS_URL must use the redis:// or rediss:// scheme (got ${parsed.protocol})`);
  }
  return value;
}

/**
 * Parse and validate gateway configuration from environment variables.
 * Every invalid value produces a descriptive error so a misconfigured
 * container fails fast at startup rather than at the first connection.
 */
export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const port = parseIntegerEnv(env, 'PORT', DEFAULT_PORT, 0, 65535);

  const host = env.HOST?.trim() || DEFAULT_HOST;

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  const redisUrl = parseRedisUrl(env);

  const jwtSecret = env.JWT_SECRET;
  if (jwtSecret === undefined || jwtSecret.length === 0) {
    throw new Error('JWT_SECRET is required');
  }
  if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters long`);
  }

  const jwtIssuer = env.JWT_ISSUER?.trim() || DEFAULT_JWT_ISSUER;
  const jwtAudience = env.JWT_AUDIENCE?.trim() || DEFAULT_JWT_AUDIENCE;

  const instanceId = env.INSTANCE_ID ?? randomUUID();
  if (instanceId.length !== INSTANCE_ID_LENGTH) {
    throw new Error(
      `INSTANCE_ID must be exactly ${INSTANCE_ID_LENGTH} characters long (got ${instanceId.length})`,
    );
  }

  const snapshotUpdateThreshold = parseIntegerEnv(
    env,
    'SNAPSHOT_UPDATE_THRESHOLD',
    DEFAULT_SNAPSHOT_UPDATE_THRESHOLD,
    1,
  );
  const snapshotIdleMs = parseIntegerEnv(env, 'SNAPSHOT_IDLE_MS', DEFAULT_SNAPSHOT_IDLE_MS, 1);
  const rateLimitPerSec = parseIntegerEnv(
    env,
    'WS_RATE_LIMIT_PER_SEC',
    WS_DEFAULT_RATE_LIMIT_PER_SEC,
    1,
  );
  const rateLimitBurst = parseIntegerEnv(
    env,
    'WS_RATE_LIMIT_BURST',
    WS_DEFAULT_RATE_LIMIT_PER_SEC,
    1,
  );
  const maxPayloadBytes = parseIntegerEnv(
    env,
    'WS_MAX_PAYLOAD_BYTES',
    WS_DEFAULT_MAX_PAYLOAD_BYTES,
    1,
  );
  const nodeEnv = env.NODE_ENV?.trim() || DEFAULT_NODE_ENV;

  return {
    port,
    host,
    databaseUrl,
    redisUrl,
    jwtSecret,
    jwtIssuer,
    jwtAudience,
    instanceId,
    s3: loadS3Config(env),
    snapshotUpdateThreshold,
    snapshotIdleMs,
    rateLimitPerSec,
    rateLimitBurst,
    maxPayloadBytes,
    nodeEnv,
  };
}
