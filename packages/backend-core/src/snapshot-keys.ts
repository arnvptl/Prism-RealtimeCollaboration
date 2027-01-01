const DOC_ID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Object-storage key for a full Yjs state snapshot.
 * Versions are monotonic per document and never reused, so keys never collide.
 */
export function snapshotS3Key(docId: string, version: number): string {
  if (!DOC_ID_PATTERN.test(docId)) {
    throw new RangeError(`Invalid document id for snapshot key: ${docId}`);
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new RangeError(`Invalid snapshot version: ${version}`);
  }
  return `documents/${docId}/snapshots/v${version}.bin`;
}

/** Parse `documents/{docId}/snapshots/v{version}.bin`, returning null when malformed. */
export function parseSnapshotS3Key(
  key: string,
): { docId: string; version: number } | null {
  const match = /^documents\/([^/]+)\/snapshots\/v([1-9][0-9]*)\.bin$/.exec(key);
  if (!match) return null;
  const docId = match[1] as string;
  const version = Number(match[2]);
  if (!DOC_ID_PATTERN.test(docId) || !Number.isSafeInteger(version) || version < 1) return null;
  return { docId, version };
}
