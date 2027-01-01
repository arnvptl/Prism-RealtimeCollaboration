/**
 * Redis Pub/Sub wire contracts shared by the WS gateway and the REST API.
 *
 * Data plane   : channel `doc:{docId}`      — Yjs updates and awareness updates.
 * Control plane: channel `doc-ctrl:{docId}` — JSON control events (snapshot restore).
 *
 * Data-plane messages are JSON envelopes carrying base64 payloads:
 *
 *   doc update : { v: 1, kind: 'doc-update', origin, seq, payload }
 *   awareness  : { v: 1, kind: 'awareness',  origin, payload }
 *
 * `origin` is the 36-character instance id of the gateway that published the
 * message. A gateway MUST ignore messages whose origin equals its own id; this
 * is what prevents echo loops across replicas. JSON + base64 is used instead of
 * a binary frame so the payload is identical whether the Redis client hands
 * Pub/Sub messages to the listener as strings or Buffers.
 */

export const REDIS_DOC_CHANNEL_PREFIX = 'doc:';
export const REDIS_CONTROL_CHANNEL_PREFIX = 'doc-ctrl:';
/** Pattern used with Redis PSUBSCRIBE for control events. */
export const REDIS_CONTROL_CHANNEL_PATTERN = `${REDIS_CONTROL_CHANNEL_PREFIX}*`;
/** Pattern used with Redis PSUBSCRIBE for data-plane messages. */
export const REDIS_DOC_CHANNEL_PATTERN = `${REDIS_DOC_CHANNEL_PREFIX}*`;

/** Gateway instance ids are UUID strings: exactly 36 ASCII characters. */
export const INSTANCE_ID_LENGTH = 36;
export const PUBSUB_ENVELOPE_VERSION = 1;

export interface PubSubDocUpdate {
  kind: 'doc-update';
  originId: string;
  /** Global per-document update sequence assigned by Postgres before publishing. */
  seq: number;
  payload: Uint8Array;
}

export interface PubSubAwareness {
  kind: 'awareness';
  originId: string;
  payload: Uint8Array;
}

export type PubSubMessage = PubSubDocUpdate | PubSubAwareness;

function assertOriginId(originId: string): void {
  if (typeof originId !== 'string' || originId.length !== INSTANCE_ID_LENGTH) {
    throw new RangeError(
      `originId must be a ${INSTANCE_ID_LENGTH}-character instance id (got ${originId.length})`,
    );
  }
}

export function docChannel(docId: string): string {
  return `${REDIS_DOC_CHANNEL_PREFIX}${docId}`;
}

export function docControlChannel(docId: string): string {
  return `${REDIS_CONTROL_CHANNEL_PREFIX}${docId}`;
}

/** Extract the docId from a `doc-ctrl:{docId}` channel name, or null. */
export function parseDocControlChannel(channel: string): string | null {
  if (!channel.startsWith(REDIS_CONTROL_CHANNEL_PREFIX)) return null;
  const docId = channel.slice(REDIS_CONTROL_CHANNEL_PREFIX.length);
  return docId.length > 0 ? docId : null;
}

/** Extract the docId from a `doc:{docId}` channel name, or null. */
export function parseDocChannel(channel: string): string | null {
  if (!channel.startsWith(REDIS_DOC_CHANNEL_PREFIX)) return null;
  const docId = channel.slice(REDIS_DOC_CHANNEL_PREFIX.length);
  return docId.length > 0 ? docId : null;
}

export function encodeDocUpdateMessage(originId: string, seq: number, update: Uint8Array): string {
  assertOriginId(originId);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new RangeError(`seq must be a non-negative safe integer (got ${seq})`);
  }
  return JSON.stringify({
    v: PUBSUB_ENVELOPE_VERSION,
    kind: 'doc-update',
    origin: originId,
    seq,
    payload: Buffer.from(update).toString('base64'),
  });
}

export function encodeAwarenessMessage(originId: string, awarenessUpdate: Uint8Array): string {
  assertOriginId(originId);
  return JSON.stringify({
    v: PUBSUB_ENVELOPE_VERSION,
    kind: 'awareness',
    origin: originId,
    payload: Buffer.from(awarenessUpdate).toString('base64'),
  });
}

function toUtf8String(data: string | Uint8Array | Buffer): string {
  return typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
}

/** Returns null for malformed payloads; never throws on untrusted input. */
export function decodePubSubMessage(data: string | Uint8Array | Buffer): PubSubMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(toUtf8String(data));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.v !== PUBSUB_ENVELOPE_VERSION) return null;
  if (typeof record.origin !== 'string' || record.origin.length !== INSTANCE_ID_LENGTH) return null;
  if (typeof record.payload !== 'string') return null;
  const payload = Buffer.from(record.payload, 'base64');

  if (record.kind === 'doc-update') {
    if (typeof record.seq !== 'number' || !Number.isSafeInteger(record.seq) || record.seq < 0) {
      return null;
    }
    return { kind: 'doc-update', originId: record.origin, seq: record.seq, payload };
  }
  if (record.kind === 'awareness') {
    return { kind: 'awareness', originId: record.origin, payload };
  }
  return null;
}

/** Control-plane event published after POST /api/documents/:id/restore commits. */
export interface DocumentRestoredEvent {
  type: 'document-restored';
  docId: string;
  /** New document epoch; any gateway room with a lower epoch is stale. */
  epoch: number;
  /** Version of the snapshot created by the restore. */
  snapshotVersion: number;
  /** Historical snapshot version whose state was restored. */
  restoredFromVersion: number;
  restoredBy: string;
}

export type DocumentControlEvent = DocumentRestoredEvent;

export function encodeControlEvent(event: DocumentControlEvent): string {
  return JSON.stringify(event);
}

export function parseControlEvent(raw: string | Uint8Array | Buffer): DocumentControlEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(toUtf8String(raw));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    record.type !== 'document-restored' ||
    typeof record.docId !== 'string' ||
    typeof record.epoch !== 'number' ||
    !Number.isInteger(record.epoch) ||
    typeof record.snapshotVersion !== 'number' ||
    typeof record.restoredFromVersion !== 'number' ||
    typeof record.restoredBy !== 'string'
  ) {
    return null;
  }
  return {
    type: 'document-restored',
    docId: record.docId,
    epoch: record.epoch,
    snapshotVersion: record.snapshotVersion,
    restoredFromVersion: record.restoredFromVersion,
    restoredBy: record.restoredBy,
  };
}
