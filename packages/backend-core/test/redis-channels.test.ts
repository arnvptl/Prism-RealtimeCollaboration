import { describe, expect, it } from 'vitest';
import {
  decodePubSubMessage,
  docChannel,
  docControlChannel,
  encodeAwarenessMessage,
  encodeControlEvent,
  encodeDocUpdateMessage,
  parseControlEvent,
  parseDocChannel,
  parseDocControlChannel,
  INSTANCE_ID_LENGTH,
} from '../src/index';

const ORIGIN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('redis channel names', () => {
  it('builds and parses data-plane channels', () => {
    expect(docChannel('abc')).toBe('doc:abc');
    expect(parseDocChannel('doc:abc')).toBe('abc');
    expect(parseDocChannel('doc-ctrl:abc')).toBeNull();
    expect(parseDocChannel('doc:')).toBeNull();
  });

  it('builds and parses control-plane channels', () => {
    expect(docControlChannel('abc')).toBe('doc-ctrl:abc');
    expect(parseDocControlChannel('doc-ctrl:abc')).toBe('abc');
    expect(parseDocControlChannel('doc:abc')).toBeNull();
    expect(parseDocControlChannel('doc-ctrl:')).toBeNull();
  });
});

describe('pub/sub envelope', () => {
  it('round-trips binary-safe doc updates (including bytes invalid as UTF-8)', () => {
    const payload = new Uint8Array([0, 255, 254, 1, 2, 128, 0, 10, 13]);
    const encoded = encodeDocUpdateMessage(ORIGIN, 42, payload);
    expect(typeof encoded).toBe('string');
    const decoded = decodePubSubMessage(encoded);
    expect(decoded).toEqual({ kind: 'doc-update', originId: ORIGIN, seq: 42, payload });
    if (decoded?.kind === 'doc-update') {
      expect(Array.from(decoded.payload)).toEqual(Array.from(payload));
    }
  });

  it('round-trips awareness messages', () => {
    const payload = new Uint8Array([7, 8, 9]);
    const decoded = decodePubSubMessage(encodeAwarenessMessage(OTHER, payload));
    expect(decoded?.kind).toBe('awareness');
    expect(decoded?.originId).toBe(OTHER);
    expect(Array.from(decoded?.payload ?? [])).toEqual([7, 8, 9]);
  });

  it('rejects origin ids that are not 36 characters', () => {
    expect(() => encodeDocUpdateMessage('short', 1, new Uint8Array([1]))).toThrow(RangeError);
    expect(() => encodeAwarenessMessage('x'.repeat(INSTANCE_ID_LENGTH + 1), new Uint8Array([1]))).toThrow(
      RangeError,
    );
  });

  it('returns null for malformed JSON, wrong versions, wrong kinds, and bad seq values', () => {
    expect(decodePubSubMessage('not json')).toBeNull();
    expect(decodePubSubMessage('')).toBeNull();
    expect(decodePubSubMessage(JSON.stringify({ v: 2, kind: 'doc-update', origin: ORIGIN, seq: 1, payload: '' }))).toBeNull();
    expect(decodePubSubMessage(JSON.stringify({ v: 1, kind: 'other', origin: ORIGIN, seq: 1, payload: '' }))).toBeNull();
    expect(decodePubSubMessage(JSON.stringify({ v: 1, kind: 'doc-update', origin: 'short', seq: 1, payload: '' }))).toBeNull();
    expect(decodePubSubMessage(JSON.stringify({ v: 1, kind: 'doc-update', origin: ORIGIN, seq: -1, payload: '' }))).toBeNull();
    expect(decodePubSubMessage(JSON.stringify({ v: 1, kind: 'doc-update', origin: ORIGIN, seq: 1.5, payload: '' }))).toBeNull();
    expect(decodePubSubMessage(JSON.stringify({ v: 1, kind: 'doc-update', origin: ORIGIN, seq: 1, payload: 7 }))).toBeNull();
  });

  it('accepts Buffer input so listeners work regardless of client encoding mode', () => {
    const encoded = encodeDocUpdateMessage(ORIGIN, 7, new Uint8Array([1, 2, 3]));
    const decoded = decodePubSubMessage(Buffer.from(encoded, 'utf8'));
    expect(decoded).toMatchObject({ kind: 'doc-update', originId: ORIGIN, seq: 7 });
  });
});

describe('control events', () => {
  it('round-trips a document-restored event', () => {
    const event = {
      type: 'document-restored' as const,
      docId: 'doc-1',
      epoch: 3,
      snapshotVersion: 9,
      restoredFromVersion: 2,
      restoredBy: 'user-1',
    };
    expect(parseControlEvent(encodeControlEvent(event))).toEqual(event);
  });

  it('returns null for malformed control events', () => {
    expect(parseControlEvent('nope')).toBeNull();
    expect(parseControlEvent('{}')).toBeNull();
    expect(parseControlEvent(JSON.stringify({ type: 'document-restored', docId: 'd', epoch: 1.5 }))).toBeNull();
    expect(
      parseControlEvent(
        JSON.stringify({ type: 'unknown', docId: 'd', epoch: 1, snapshotVersion: 1, restoredFromVersion: 1, restoredBy: 'u' }),
      ),
    ).toBeNull();
  });
});
