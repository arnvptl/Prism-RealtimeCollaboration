import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_ISSUER,
  DEFAULT_SNAPSHOT_IDLE_MS,
  DEFAULT_SNAPSHOT_UPDATE_THRESHOLD,
  WS_DEFAULT_MAX_PAYLOAD_BYTES,
  WS_DEFAULT_RATE_LIMIT_PER_SEC,
} from '@collab/shared';
import { loadGatewayConfig } from '../../src/config';

const SECRET = '0123456789abcdef0123456789abcdef'; // exactly 32 chars
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: 'postgres://collab:collab@localhost:5432/collab_test',
    JWT_SECRET: SECRET,
    ...overrides,
  };
}

describe('loadGatewayConfig', () => {
  it('applies documented defaults for a minimal environment', () => {
    const config = loadGatewayConfig(baseEnv());

    expect(config.port).toBe(4001);
    expect(config.host).toBe('0.0.0.0');
    expect(config.databaseUrl).toBe('postgres://collab:collab@localhost:5432/collab_test');
    expect(config.redisUrl).toBe('redis://localhost:6379');
    expect(config.jwtSecret).toBe(SECRET);
    expect(config.jwtIssuer).toBe(DEFAULT_JWT_ISSUER);
    expect(config.jwtAudience).toBe(DEFAULT_JWT_AUDIENCE);
    expect(config.instanceId).toHaveLength(36);
    expect(config.instanceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(config.s3).toEqual({
      endpoint: 'http://localhost:9000',
      region: 'us-east-1',
      accessKey: 'minioadmin',
      secretKey: 'minioadmin',
      bucket: 'collab-snapshots',
      forcePathStyle: true,
    });
    expect(config.snapshotUpdateThreshold).toBe(DEFAULT_SNAPSHOT_UPDATE_THRESHOLD);
    expect(config.snapshotIdleMs).toBe(DEFAULT_SNAPSHOT_IDLE_MS);
    expect(config.rateLimitPerSec).toBe(WS_DEFAULT_RATE_LIMIT_PER_SEC);
    expect(config.rateLimitBurst).toBe(WS_DEFAULT_RATE_LIMIT_PER_SEC);
    expect(config.maxPayloadBytes).toBe(WS_DEFAULT_MAX_PAYLOAD_BYTES);
    expect(config.nodeEnv).toBe('development');
  });

  it('generates a distinct instance id per call when INSTANCE_ID is absent', () => {
    const first = loadGatewayConfig(baseEnv());
    const second = loadGatewayConfig(baseEnv());
    expect(first.instanceId).not.toBe(second.instanceId);
  });

  it('parses explicit overrides', () => {
    const config = loadGatewayConfig(
      baseEnv({
        PORT: '0',
        HOST: '127.0.0.1',
        REDIS_URL: 'rediss://redis.internal:6380',
        JWT_ISSUER: 'custom-issuer',
        JWT_AUDIENCE: 'custom-audience',
        INSTANCE_ID,
        SNAPSHOT_UPDATE_THRESHOLD: '5',
        SNAPSHOT_IDLE_MS: '300',
        WS_RATE_LIMIT_PER_SEC: '25',
        WS_RATE_LIMIT_BURST: '10',
        WS_MAX_PAYLOAD_BYTES: '2048',
        NODE_ENV: 'test',
        S3_BUCKET: 'test-bucket',
        S3_ENDPOINT: 'http://minio:9000',
        S3_FORCE_PATH_STYLE: 'false',
      }),
    );

    expect(config.port).toBe(0);
    expect(config.host).toBe('127.0.0.1');
    expect(config.redisUrl).toBe('rediss://redis.internal:6380');
    expect(config.jwtIssuer).toBe('custom-issuer');
    expect(config.jwtAudience).toBe('custom-audience');
    expect(config.instanceId).toBe(INSTANCE_ID);
    expect(config.snapshotUpdateThreshold).toBe(5);
    expect(config.snapshotIdleMs).toBe(300);
    expect(config.rateLimitPerSec).toBe(25);
    expect(config.rateLimitBurst).toBe(10);
    expect(config.maxPayloadBytes).toBe(2048);
    expect(config.nodeEnv).toBe('test');
    expect(config.s3.bucket).toBe('test-bucket');
    expect(config.s3.endpoint).toBe('http://minio:9000');
    expect(config.s3.forcePathStyle).toBe(false);
  });

  it('treats blank numeric/string env values as unset so compose defaults work', () => {
    const config = loadGatewayConfig(baseEnv({ PORT: '', HOST: '  ', JWT_ISSUER: '' }));
    expect(config.port).toBe(4001);
    expect(config.host).toBe('0.0.0.0');
    expect(config.jwtIssuer).toBe(DEFAULT_JWT_ISSUER);
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadGatewayConfig({ JWT_SECRET: SECRET })).toThrow(/DATABASE_URL/);
    expect(() => loadGatewayConfig(baseEnv({ DATABASE_URL: '   ' }))).toThrow(/DATABASE_URL/);
  });

  it('requires JWT_SECRET of at least 32 characters', () => {
    expect(() => loadGatewayConfig({ DATABASE_URL: 'postgres://localhost/x' })).toThrow(
      /JWT_SECRET/,
    );
    expect(() =>
      loadGatewayConfig({ DATABASE_URL: 'postgres://localhost/x', JWT_SECRET: 'too-short' }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      loadGatewayConfig({
        DATABASE_URL: 'postgres://localhost/x',
        JWT_SECRET: 'x'.repeat(31),
      }),
    ).toThrow(/at least 32/);
    expect(() =>
      loadGatewayConfig({
        DATABASE_URL: 'postgres://localhost/x',
        JWT_SECRET: 'x'.repeat(32),
      }),
    ).not.toThrow();
  });

  it('requires INSTANCE_ID to be exactly 36 characters', () => {
    expect(() => loadGatewayConfig(baseEnv({ INSTANCE_ID: 'short' }))).toThrow(/INSTANCE_ID/);
    expect(() => loadGatewayConfig(baseEnv({ INSTANCE_ID: `${INSTANCE_ID}-extra` }))).toThrow(
      /INSTANCE_ID/,
    );
    expect(() => loadGatewayConfig(baseEnv({ INSTANCE_ID: '' }))).toThrow(/INSTANCE_ID/);
  });

  it('rejects invalid numeric values with descriptive errors', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['PORT', 'abc', /PORT must be an integer/],
      ['PORT', '1.5', /PORT must be an integer/],
      ['PORT', '70000', /PORT must be between 0 and 65535/],
      ['PORT', '-1', /PORT must be between 0 and 65535/],
      ['SNAPSHOT_UPDATE_THRESHOLD', '0', /SNAPSHOT_UPDATE_THRESHOLD/],
      ['SNAPSHOT_UPDATE_THRESHOLD', 'many', /SNAPSHOT_UPDATE_THRESHOLD/],
      ['SNAPSHOT_IDLE_MS', '0', /SNAPSHOT_IDLE_MS/],
      ['SNAPSHOT_IDLE_MS', '-100', /SNAPSHOT_IDLE_MS/],
      ['WS_RATE_LIMIT_PER_SEC', '0', /WS_RATE_LIMIT_PER_SEC/],
      ['WS_RATE_LIMIT_BURST', '0', /WS_RATE_LIMIT_BURST/],
      ['WS_MAX_PAYLOAD_BYTES', '0', /WS_MAX_PAYLOAD_BYTES/],
      ['WS_MAX_PAYLOAD_BYTES', '1e6', /WS_MAX_PAYLOAD_BYTES/],
    ];
    for (const [name, value, pattern] of cases) {
      expect(() => loadGatewayConfig(baseEnv({ [name]: value })), `${name}=${value}`).toThrow(
        pattern,
      );
    }
  });

  it('rejects malformed REDIS_URL values', () => {
    expect(() => loadGatewayConfig(baseEnv({ REDIS_URL: 'not a url' }))).toThrow(/REDIS_URL/);
    expect(() => loadGatewayConfig(baseEnv({ REDIS_URL: 'http://localhost:6379' }))).toThrow(
      /REDIS_URL/,
    );
  });

  it('surfaces invalid S3 settings from loadS3Config', () => {
    expect(() => loadGatewayConfig(baseEnv({ S3_FORCE_PATH_STYLE: 'yes' }))).toThrow(
      /S3_FORCE_PATH_STYLE/,
    );
  });
});
