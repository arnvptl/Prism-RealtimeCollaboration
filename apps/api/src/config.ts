import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  MIN_JWT_SECRET_LENGTH,
} from '@collab/shared';
import { loadS3Config, type S3Config } from '@collab/backend-core';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface ApiConfig {
  port: number;
  host: string;
  databaseUrl: string;
  redisUrl: string;
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  jwtTtlSeconds: number;
  corsOrigins: string[];
  s3: S3Config;
  /** Optional override; when null the migrator resolves `<app>/migrations`. */
  migrationsDir: string | null;
  nodeEnv: string;
}

const DEFAULT_CORS_ORIGINS = 'http://localhost:5173,http://localhost:8080';

function parseInteger(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new ConfigError(`${name} must be an integer (got "${raw}")`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return value;
}

function parseDatabaseUrl(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) throw new ConfigError('DATABASE_URL is required');
  if (!/^postgres(ql)?:\/\//.test(value)) {
    throw new ConfigError('DATABASE_URL must start with postgres:// or postgresql://');
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const jwtSecret = env.JWT_SECRET ?? '';
  if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new ConfigError(
      `JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters (got ${jwtSecret.length})`,
    );
  }

  const corsRaw = (env.CORS_ORIGIN ?? DEFAULT_CORS_ORIGINS).trim();
  const corsOrigins = corsRaw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  if (corsOrigins.length === 0) {
    throw new ConfigError('CORS_ORIGIN must contain at least one origin or "*"');
  }

  return {
    port: parseInteger(env.PORT, 'PORT', 4000, 1, 65_535),
    host: env.HOST?.trim() || '0.0.0.0',
    databaseUrl: parseDatabaseUrl(env.DATABASE_URL),
    redisUrl: env.REDIS_URL?.trim() || 'redis://localhost:6379',
    jwtSecret,
    jwtIssuer: env.JWT_ISSUER?.trim() || DEFAULT_JWT_ISSUER,
    jwtAudience: env.JWT_AUDIENCE?.trim() || DEFAULT_JWT_AUDIENCE,
    jwtTtlSeconds: parseInteger(env.JWT_TTL_SECONDS, 'JWT_TTL_SECONDS', 3600, 1, 31_536_000),
    corsOrigins,
    s3: loadS3Config(env),
    migrationsDir: env.MIGRATIONS_DIR?.trim() || null,
    nodeEnv: env.NODE_ENV?.trim() || 'development',
  };
}
