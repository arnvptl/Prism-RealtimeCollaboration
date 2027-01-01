import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

export interface S3Config {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  forcePathStyle: boolean;
}

export interface SnapshotStore {
  /** Create the bucket when missing; safe to call on every boot. */
  ensureBucket(): Promise<void>;
  put(key: string, data: Uint8Array): Promise<void>;
  /** Throws when the object does not exist or storage is unavailable. */
  get(key: string): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
}

export function loadS3Config(env: NodeJS.ProcessEnv = process.env): S3Config {
  const forcePathStyleRaw = env.S3_FORCE_PATH_STYLE ?? 'true';
  if (forcePathStyleRaw !== 'true' && forcePathStyleRaw !== 'false') {
    throw new Error('S3_FORCE_PATH_STYLE must be "true" or "false"');
  }
  const config: S3Config = {
    endpoint: env.S3_ENDPOINT ?? 'http://localhost:9000',
    region: env.S3_REGION ?? 'us-east-1',
    accessKey: env.S3_ACCESS_KEY ?? 'minioadmin',
    secretKey: env.S3_SECRET_KEY ?? 'minioadmin',
    bucket: env.S3_BUCKET ?? 'collab-snapshots',
    forcePathStyle: forcePathStyleRaw === 'true',
  };
  if (config.bucket.trim().length === 0) {
    throw new Error('S3_BUCKET must not be empty');
  }
  return config;
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { name?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const code = typeof record.Code === 'string' ? record.Code : record.name;
  return (
    code === 'NotFound' ||
    code === 'NoSuchKey' ||
    code === 'NoSuchBucket' ||
    record.$metadata?.httpStatusCode === 404
  );
}

export function createS3SnapshotStore(config: S3Config): SnapshotStore {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
  });

  return {
    async ensureBucket(): Promise<void> {
      try {
        await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
        try {
          await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
        } catch (createError) {
          const name =
            typeof createError === 'object' && createError !== null
              ? (createError as { name?: unknown }).name
              : undefined;
          // Another replica may have created it between HeadBucket and CreateBucket.
          if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') {
            throw createError;
          }
        }
      }
    },

    async put(key: string, data: Uint8Array): Promise<void> {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: data,
          ContentType: 'application/octet-stream',
        }),
      );
    },

    async get(key: string): Promise<Uint8Array> {
      const response = await client.send(
        new GetObjectCommand({ Bucket: config.bucket, Key: key }),
      );
      if (!response.Body) {
        throw new Error(`Snapshot object ${key} has no body`);
      }
      return response.Body.transformToByteArray();
    },

    async delete(key: string): Promise<void> {
      await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
    },
  };
}
