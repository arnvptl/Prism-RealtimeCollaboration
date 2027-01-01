import { WS_PATH_PREFIX } from '@collab/shared';

/**
 * Extract the `{docId}` segment from a WebSocket upgrade URL of the form
 * `/ws/{docId}` (query string ignored). Returns null when the path is not
 * exactly one non-empty segment under `/ws/`.
 */
export function parseDocIdFromPath(rawUrl: string | undefined): string | null {
  let pathname: string;
  try {
    pathname = new URL(rawUrl ?? '/', 'http://localhost').pathname;
  } catch {
    return null;
  }
  const prefix = `${WS_PATH_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const encoded = pathname.slice(prefix.length);
  if (encoded.length === 0 || encoded.includes('/')) return null;
  try {
    const docId = decodeURIComponent(encoded);
    return docId.length > 0 ? docId : null;
  } catch {
    return null;
  }
}
