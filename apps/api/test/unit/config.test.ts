import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config';

const SECRET = 'test-secret-0123456789abcdefghijklmnop';
const DATABASE_URL = 'postgres://collab:collab@localhost:5432/collab_test';

function validEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL,
    JWT_SECRET: SECRET,
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('applies documented defaults', () => {
    const config = loadConfig(validEnv());
    expect(config.port).toBe(4000);
    expect(config.host).toBe('0.0.0.0');
    expect(config.databaseUrl).toBe(DATABASE_URL);
    expect(config.redisUrl).toBe('redis://localhost:6379');
    expect(config.jwtSecret).toBe(SECRET);
    expect(config.jwtIssuer).toBe('collab-editor');
    expect(config.jwtAudience).toBe('collab-api');
    expect(config.jwtTtlSeconds).toBe(3600);
    expect(config.corsOrigins).toEqual(['http://localhost:5173', 'http://localhost:8080']);
    expect(config.migrationsDir).toBeNull();
    expect(config.s3).toEqual({
      endpoint: 'http://localhost:9000',
      region: 'us-east-1',
      accessKey: 'minioadmin',
      secretKey: 'minioadmin',
      bucket: 'collab-snapshots',
      forcePathStyle: true,
    });
  });

  it('requires DATABASE_URL and a 32+ character JWT_SECRET', () => {
    expect(() => loadConfig(validEnv({ DATABASE_URL: undefined }))).toThrow(ConfigError);
    expect(() => loadConfig(validEnv({ DATABASE_URL: 'mysql://localhost/db' }))).toThrow(ConfigError);
    expect(() => loadConfig(validEnv({ JWT_SECRET: 'short' }))).toThrow(ConfigError);
    expect(() => loadConfig(validEnv({ JWT_SECRET: undefined }))).toThrow(ConfigError);
    // Exactly 32 characters is accepted.
    expect(loadConfig(validEnv({ JWT_SECRET: 'x'.repeat(32) })).jwtSecret).toHaveLength(32);
  });

  it('parses overrides and normalizes CORS origins', () => {
    const config = loadConfig(
      validEnv({
        PORT: '4100',
        HOST: '127.0.0.1',
        REDIS_URL: 'redis://redis:6379',
        JWT_ISSUER: 'custom-issuer',
        JWT_AUDIENCE: 'custom-audience',
        JWT_TTL_SECONDS: '900',
        CORS_ORIGIN: ' https://app.example.com , http://localhost:8080 ,',
        MIGRATIONS_DIR: '/app/migrations',
        S3_ENDPOINT: 'http://minio:9000',
        S3_BUCKET: 'snapshots',
        S3_FORCE_PATH_STYLE: 'false',
      }),
    );
    expect(config.port).toBe(4100);
    expect(config.host).toBe('127.0.0.1');
    expect(config.redisUrl).toBe('redis://redis:6379');
    expect(config.jwtIssuer).toBe('custom-issuer');
    expect(config.jwtAudience).toBe('custom-audience');
    expect(config.jwtTtlSeconds).toBe(900);
    expect(config.corsOrigins).toEqual(['https://app.example.com', 'http://localhost:8080']);
    expect(config.migrationsDir).toBe('/app/migrations');
    expect(config.s3.endpoint).toBe('http://minio:9000');
    expect(config.s3.bucket).toBe('snapshots');
    expect(config.s3.forcePathStyle).toBe(false);
  });

  it('rejects out-of-range or non-numeric integers', () => {
    for (const bad of ['0', '70000', '-1', 'abc', '12.5', '1e3']) {
      expect(() => loadConfig(validEnv({ PORT: bad }))).toThrow(ConfigError);
    }
    for (const bad of ['0', 'abc', '-5']) {
      expect(() => loadConfig(validEnv({ JWT_TTL_SECONDS: bad }))).toThrow(ConfigError);
    }
  });

  it('rejects an empty CORS origin list', () => {
    expect(() => loadConfig(validEnv({ CORS_ORIGIN: ' , ' }))).toThrow(ConfigError);
  });
});
