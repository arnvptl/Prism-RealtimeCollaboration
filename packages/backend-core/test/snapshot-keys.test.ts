import { describe, expect, it } from 'vitest';
import { loadS3Config, parseSnapshotS3Key, snapshotS3Key } from '../src/index';

const DOC_ID = '0b6f3a2e-6a8f-4d1c-9f0e-2f6a1b7c8d9e';

describe('snapshot object keys', () => {
  it('builds deterministic keys under documents/{docId}/snapshots/v{version}.bin', () => {
    expect(snapshotS3Key(DOC_ID, 1)).toBe(`documents/${DOC_ID}/snapshots/v1.bin`);
    expect(snapshotS3Key(DOC_ID, 1234)).toBe(`documents/${DOC_ID}/snapshots/v1234.bin`);
    expect(snapshotS3Key(DOC_ID.toUpperCase(), 2)).toBe(
      `documents/${DOC_ID.toUpperCase()}/snapshots/v2.bin`,
    );
  });

  it('rejects invalid document ids and versions', () => {
    for (const badId of ['', 'not-a-uuid', 'doc-1', `${DOC_ID}/../x`]) {
      expect(() => snapshotS3Key(badId, 1)).toThrow(RangeError);
    }
    for (const badVersion of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => snapshotS3Key(DOC_ID, badVersion)).toThrow(RangeError);
    }
  });

  it('parses keys it produced', () => {
    for (const version of [1, 9, 1000]) {
      const key = snapshotS3Key(DOC_ID, version);
      expect(parseSnapshotS3Key(key)).toEqual({ docId: DOC_ID, version });
    }
  });

  it('returns null for malformed keys', () => {
    const malformed = [
      '',
      `documents/${DOC_ID}/snapshots/v0.bin`,
      `documents/${DOC_ID}/snapshots/v01.bin`,
      `documents/${DOC_ID}/snapshots/v1.json`,
      `documents/${DOC_ID}/v1.bin`,
      `documents/not-a-uuid/snapshots/v1.bin`,
      `other/${DOC_ID}/snapshots/v1.bin`,
      `documents/${DOC_ID}/snapshots/v1.bin/extra`,
    ];
    for (const key of malformed) {
      expect(parseSnapshotS3Key(key)).toBeNull();
    }
  });
});

describe('loadS3Config', () => {
  it('defaults to local MinIO with path-style addressing', () => {
    expect(loadS3Config({})).toEqual({
      endpoint: 'http://localhost:9000',
      region: 'us-east-1',
      accessKey: 'minioadmin',
      secretKey: 'minioadmin',
      bucket: 'collab-snapshots',
      forcePathStyle: true,
    });
  });

  it('reads overrides from the environment', () => {
    expect(
      loadS3Config({
        S3_ENDPOINT: 'https://s3.example.com',
        S3_REGION: 'eu-west-1',
        S3_ACCESS_KEY: 'key',
        S3_SECRET_KEY: 'secret',
        S3_BUCKET: 'snapshots-prod',
        S3_FORCE_PATH_STYLE: 'false',
      }),
    ).toEqual({
      endpoint: 'https://s3.example.com',
      region: 'eu-west-1',
      accessKey: 'key',
      secretKey: 'secret',
      bucket: 'snapshots-prod',
      forcePathStyle: false,
    });
  });

  it('rejects invalid force-path-style values and blank buckets', () => {
    expect(() => loadS3Config({ S3_FORCE_PATH_STYLE: 'yes' })).toThrow();
    expect(() => loadS3Config({ S3_BUCKET: '   ' })).toThrow();
  });
});
