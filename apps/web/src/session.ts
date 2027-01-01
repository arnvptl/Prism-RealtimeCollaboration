import type { AuthResponse } from '@collab/shared';

export const SESSION_STORAGE_KEY = 'collab.auth';
export const OPEN_DOC_STORAGE_KEY = 'collab.openDocId';

export type Session = AuthResponse;

function isSession(value: unknown): value is Session {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.token !== 'string' || candidate.token.length === 0) return false;
  if (typeof candidate.expiresAt !== 'string') return false;
  if (typeof candidate.user !== 'object' || candidate.user === null) return false;
  const user = candidate.user as Record<string, unknown>;
  return typeof user.id === 'string' && typeof user.email === 'string';
}

export function isSessionExpired(session: Session): boolean {
  const expiresAt = Date.parse(session.expiresAt);
  return Number.isNaN(expiresAt) || expiresAt <= Date.now();
}

/** Reads the persisted session; expired or malformed entries are treated as signed out. */
export function loadSession(): Session | null {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isSession(parsed) || isSessionExpired(parsed)) {
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveSession(session: Session): void {
  try {
    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Storage may be unavailable (private mode / quota); the in-memory session still works.
  }
}

export function clearSession(): void {
  try {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function loadOpenDocId(): string | null {
  try {
    return window.sessionStorage.getItem(OPEN_DOC_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function saveOpenDocId(docId: string): void {
  try {
    window.sessionStorage.setItem(OPEN_DOC_STORAGE_KEY, docId);
  } catch {
    // ignore
  }
}

export function clearOpenDocId(): void {
  try {
    window.sessionStorage.removeItem(OPEN_DOC_STORAGE_KEY);
  } catch {
    // ignore
  }
}
