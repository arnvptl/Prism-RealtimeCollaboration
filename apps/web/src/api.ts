import type {
  ApiErrorBody,
  AuthResponse,
  AuthUser,
  DocumentListResponse,
  DocumentResponse,
  DocumentSummary,
  GrantableRole,
  MeResponse,
  PermissionEntry,
  PermissionListResponse,
  PermissionResponse,
  RestoreSnapshotResponse,
  SnapshotListResponse,
  SnapshotMeta,
} from '@collab/shared';

export const API_BASE_URL = (
  (import.meta.env.VITE_API_URL as string | undefined) ?? '/api'
).replace(/\/$/, '');

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** Human-readable message for any thrown value (ApiError, Error, or unknown). */
export function getErrorMessage(
  error: unknown,
  fallback = 'Something went wrong. Please try again.',
): string {
  if (error instanceof ApiError) return error.message || fallback;
  if (error instanceof Error) return error.message || fallback;
  if (typeof error === 'string' && error.length > 0) return error;
  return fallback;
}

type UnauthorizedHandler = () => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;

/** App registers a logout callback here; invoked on 401 from authenticated requests. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string;
  /** Whether a 401 triggers the global logout handler (default: true when a token is sent). */
  handleUnauthorized?: boolean;
}

function parseErrorBody(payload: unknown): { code: string; message: string } {
  if (typeof payload === 'object' && payload !== null) {
    const envelope = payload as Partial<ApiErrorBody> & Record<string, unknown>;
    const error = envelope.error;
    if (typeof error === 'object' && error !== null) {
      const code = typeof error.code === 'string' ? error.code : 'unknown_error';
      const message = typeof error.message === 'string' ? error.message : 'Request failed';
      return { code, message };
    }
    if (typeof envelope.message === 'string') {
      return { code: 'unknown_error', message: envelope.message };
    }
  }
  return { code: 'unknown_error', message: 'Request failed' };
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, token, handleUnauthorized = token !== undefined } = options;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (connectionHasBody(body)) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Network request failed';
    throw new ApiError(0, 'network_error', `Unable to reach the server (${detail})`);
  }

  if (response.status === 204) {
    return undefined as unknown as T;
  }

  const raw = await response.text();
  let payload: unknown = null;
  if (raw.length > 0) {
    try {
      payload = JSON.parse(raw) as unknown;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const { code, message } = parseErrorBody(payload);
    if (response.status === 401 && handleUnauthorized && unauthorizedHandler) {
      unauthorizedHandler();
    }
    throw new ApiError(response.status, code, message);
  }

  return payload as T;
}

function connectionHasBody(body: unknown): boolean {
  return body !== undefined && body !== null;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export function register(input: {
  email: string;
  password: string;
  displayName: string;
}): Promise<AuthResponse> {
  return request<AuthResponse>('/auth/register', {
    method: 'POST',
    body: input,
    handleUnauthorized: false,
  });
}

export function login(input: { email: string; password: string }): Promise<AuthResponse> {
  return request<AuthResponse>('/auth/login', {
    method: 'POST',
    body: input,
    handleUnauthorized: false,
  });
}

export async function me(token: string): Promise<AuthUser> {
  const payload = await request<MeResponse | AuthUser>('/auth/me', { token });
  if (payload && typeof payload === 'object' && 'user' in payload) {
    return (payload as MeResponse).user;
  }
  return payload as AuthUser;
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

export async function listDocuments(token: string): Promise<DocumentSummary[]> {
  const payload = await request<DocumentListResponse | DocumentSummary[]>('/documents', {
    token,
  });
  return Array.isArray(payload) ? payload : (payload.documents ?? []);
}

export async function createDocument(
  token: string,
  input: { title: string },
): Promise<DocumentSummary> {
  const payload = await request<DocumentResponse | DocumentSummary>('/documents', {
    method: 'POST',
    body: input,
    token,
  });
  return unwrapDocument(payload);
}

export async function getDocument(token: string, documentId: string): Promise<DocumentSummary> {
  const payload = await request<DocumentResponse | DocumentSummary>(
    `/documents/${encodeURIComponent(documentId)}`,
    { token },
  );
  return unwrapDocument(payload);
}

export async function renameDocument(
  token: string,
  documentId: string,
  title: string,
): Promise<DocumentSummary> {
  const payload = await request<DocumentResponse | DocumentSummary>(
    `/documents/${encodeURIComponent(documentId)}`,
    { method: 'PATCH', body: { title }, token },
  );
  return unwrapDocument(payload);
}

export async function deleteDocument(token: string, documentId: string): Promise<void> {
  await request<void>(`/documents/${encodeURIComponent(documentId)}`, {
    method: 'DELETE',
    token,
  });
}

function unwrapDocument(payload: DocumentResponse | DocumentSummary): DocumentSummary {
  if (payload && typeof payload === 'object' && 'document' in payload) {
    return (payload as DocumentResponse).document;
  }
  return payload as DocumentSummary;
}

// ---------------------------------------------------------------------------
// Sharing
// ---------------------------------------------------------------------------

export async function listPermissions(
  token: string,
  documentId: string,
): Promise<PermissionEntry[]> {
  const payload = await request<PermissionListResponse | PermissionEntry[]>(
    `/documents/${encodeURIComponent(documentId)}/permissions`,
    { token },
  );
  return Array.isArray(payload) ? payload : (payload.permissions ?? []);
}

export async function grantPermission(
  token: string,
  documentId: string,
  input: { email: string; role: GrantableRole },
): Promise<PermissionEntry> {
  const payload = await request<PermissionResponse | PermissionEntry>(
    `/documents/${encodeURIComponent(documentId)}/permissions`,
    { method: 'POST', body: input, token },
  );
  if (payload && typeof payload === 'object' && 'permission' in payload) {
    return (payload as PermissionResponse).permission;
  }
  return payload as PermissionEntry;
}

export async function revokePermission(
  token: string,
  documentId: string,
  userId: string,
): Promise<void> {
  await request<void>(
    `/documents/${encodeURIComponent(documentId)}/permissions/${encodeURIComponent(userId)}`,
    { method: 'DELETE', token },
  );
}

// ---------------------------------------------------------------------------
// Snapshots / version history
// ---------------------------------------------------------------------------

export async function listSnapshots(token: string, documentId: string): Promise<SnapshotMeta[]> {
  const payload = await request<SnapshotListResponse | SnapshotMeta[]>(
    `/documents/${encodeURIComponent(documentId)}/snapshots`,
    { token },
  );
  const snapshots = Array.isArray(payload) ? payload : (payload.snapshots ?? []);
  // The API returns newest first; sort defensively in case ordering ever changes.
  return [...snapshots].sort((left, right) => right.version - left.version);
}

export async function restoreSnapshot(
  token: string,
  documentId: string,
  version: number,
): Promise<SnapshotMeta> {
  const payload = await request<RestoreSnapshotResponse | SnapshotMeta>(
    `/documents/${encodeURIComponent(documentId)}/restore`,
    { method: 'POST', body: { version }, token },
  );
  if (payload && typeof payload === 'object' && 'snapshot' in payload) {
    return (payload as RestoreSnapshotResponse).snapshot;
  }
  return payload as SnapshotMeta;
}
