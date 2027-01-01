import { expect, type Page } from '@playwright/test';

/**
 * Helpers shared by the e2e specs.
 *
 * The specs run against a live docker-compose stack (NGINX on E2E_BASE_URL,
 * REST API under /api, WebSocket gateway under /ws). API setup calls use Node's
 * built-in fetch; UI helpers drive the real React client through data-testids
 * and the window.__collab debug hook exposed by the editor.
 */

export type ConnectionStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected'
  | 'offline'
  | 'unauthorized'
  | 'forbidden';

export const TEST_PASSWORD = 'e2e-password-123';

export interface TestUser {
  token: string;
  user: {
    id: string;
    email: string;
    displayName: string;
    createdAt?: string;
  };
  email: string;
  password: string;
  displayName: string;
}

export interface TestDocument {
  id: string;
  title: string;
  ownerId: string;
  role?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface TestPermission {
  documentId?: string;
  userId: string;
  email: string;
  displayName?: string;
  role: string;
}

export interface TestSnapshot {
  id: string;
  documentId?: string;
  version: number;
  epoch?: number;
  byteSize?: number;
  updateCount?: number;
  restoredFrom?: string | null;
  createdAt?: string;
}

interface CollabDebugHook {
  getDocId(): string;
  getText(): string;
  getStateDigest(): Promise<string>;
  getStatus(): ConnectionStatus;
  setOffline(offline: boolean): void;
  isOffline(): boolean;
  getAwarenessCount(): number;
}

/** Resolves with the current base URL (kept as a function so tests can call it uniformly). */
export function defaultBaseUrl(): string {
  return process.env.E2E_BASE_URL ?? 'http://localhost:8080';
}

export function apiUrl(baseURL: string): string {
  return `${baseURL.replace(/\/$/, '')}/api`;
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

async function readBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '<unreadable body>';
  }
}

async function expectStatus(
  response: Response,
  body: string,
  expected: number | number[],
  label: string,
): Promise<void> {
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (!allowed.includes(response.status)) {
    throw new Error(
      `${label} failed with HTTP ${response.status} (expected ${allowed.join('/')}): ${body}`,
    );
  }
}

export async function registerUser(baseURL: string, prefix: string): Promise<TestUser> {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const email = `e2e-${prefix}-${unique}@example.com`;
  const displayName = `E2E ${prefix} ${unique.slice(-4)}`;
  const password = TEST_PASSWORD;

  const response = await fetch(`${apiUrl(baseURL)}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email, password, displayName }),
  });
  const body = await readBody(response);
  await expectStatus(response, body, 201, `registerUser(${prefix})`);

  let payload: { token?: string; user?: TestUser['user'] };
  try {
    payload = JSON.parse(body) as { token?: string; user?: TestUser['user'] };
  } catch {
    throw new Error(`registerUser(${prefix}) returned non-JSON body: ${body}`);
  }
  if (!payload.token || !payload.user || !payload.user.id) {
    throw new Error(`registerUser(${prefix}) returned an unexpected body: ${body}`);
  }

  return {
    token: payload.token,
    user: payload.user,
    email,
    password,
    displayName: payload.user.displayName ?? displayName,
  };
}

export async function createDocument(
  baseURL: string,
  token: string,
  title: string,
): Promise<TestDocument> {
  const response = await fetch(`${apiUrl(baseURL)}/documents`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ title }),
  });
  const body = await readBody(response);
  await expectStatus(response, body, [200, 201], 'createDocument');

  let payload: { document?: TestDocument } & Partial<TestDocument>;
  try {
    payload = JSON.parse(body) as { document?: TestDocument } & Partial<TestDocument>;
  } catch {
    throw new Error(`createDocument returned non-JSON body: ${body}`);
  }
  const document = payload.document ?? (payload as TestDocument);
  if (!document || typeof document.id !== 'string') {
    throw new Error(`createDocument returned an unexpected body: ${body}`);
  }
  return document;
}

export async function grantPermission(
  baseURL: string,
  token: string,
  docId: string,
  email: string,
  role: 'editor' | 'viewer',
): Promise<TestPermission> {
  const response = await fetch(
    `${apiUrl(baseURL)}/documents/${encodeURIComponent(docId)}/permissions`,
    {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ email, role }),
    },
  );
  const body = await readBody(response);
  await expectStatus(response, body, [200, 201], 'grantPermission');

  try {
    const payload = JSON.parse(body) as { permission?: TestPermission } & Partial<TestPermission>;
    const permission = payload.permission ?? (payload as TestPermission);
    if (!permission || typeof permission.userId !== 'string') {
      throw new Error(`grantPermission returned an unexpected body: ${body}`);
    }
    return permission;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('grantPermission')) throw error;
    throw new Error(`grantPermission returned non-JSON body: ${body}`);
  }
}

export async function listSnapshots(
  baseURL: string,
  token: string,
  docId: string,
): Promise<TestSnapshot[]> {
  const response = await fetch(
    `${apiUrl(baseURL)}/documents/${encodeURIComponent(docId)}/snapshots`,
    {
      method: 'GET',
      headers: authHeaders(token),
    },
  );
  const body = await readBody(response);
  await expectStatus(response, body, 200, 'listSnapshots');

  let payload: { snapshots?: TestSnapshot[] } | TestSnapshot[];
  try {
    payload = JSON.parse(body) as { snapshots?: TestSnapshot[] } | TestSnapshot[];
  } catch {
    throw new Error(`listSnapshots returned non-JSON body: ${body}`);
  }
  return Array.isArray(payload) ? payload : (payload.snapshots ?? []);
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

export function emailInput(page: Page) {
  return page.locator('[data-testid="email-input"]');
}

export function editorSurface(page: Page) {
  return page.locator(
    '[data-testid="editor"] [contenteditable="true"], [data-testid="editor"] .ProseMirror',
  );
}

/** Signs in through the UI and waits until the documents page is visible. */
export async function loginThroughUi(
  page: Page,
  baseURL: string,
  email: string,
  password: string,
): Promise<void> {
  await page.goto(baseURL);
  await expect(page.locator('[data-testid="auth-page"]')).toBeVisible();
  await page.locator('[data-testid="email-input"]').fill(email);
  await page.locator('[data-testid="password-input"]').fill(password);
  await page.locator('[data-testid="auth-submit"]').click();
  await expect(page.locator('[data-testid="documents-page"]')).toBeVisible();
}

/** Opens a document from the documents list and waits for the editor surface. */
export async function openDocument(page: Page, docId: string): Promise<void> {
  await page.locator(`[data-testid="doc-item"][data-doc-id="${docId}"]`).click();
  await expect(page.locator('[data-testid="editor-page"]')).toBeVisible();
  await expect(editorSurface(page).first()).toBeVisible();
}

/** Waits until the connection status badge reports the given status. */
export async function waitForStatus(page: Page, status: ConnectionStatus): Promise<void> {
  await expect(page.locator('[data-testid="connection-status"]')).toHaveAttribute(
    'data-status',
    status,
  );
}

/**
 * Focuses the editor, moves the caret to the end of the document and types text.
 * Moving to the end guarantees typed tokens are never split by a caret placed mid-text.
 */
export async function typeInEditor(page: Page, text: string, delay = 25): Promise<void> {
  await page.locator('[data-testid="editor"] .ProseMirror').click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+End' : 'Control+End');
  await page.keyboard.type(text, { delay });
}

function debugHook(page: Page): Promise<CollabDebugHook | undefined> {
  return page.evaluate(() => {
    const scope = window as unknown as { __collab?: CollabDebugHook };
    return scope.__collab;
  });
}

/** Marks the current JS realm so tests can detect that a full page reload happened. */
export async function markPageInstance(page: Page, marker: string): Promise<void> {
  await page.evaluate((value) => {
    (window as unknown as Record<string, unknown>).__e2eInstanceMarker = value;
  }, marker);
}

export async function getPageInstanceMarker(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const value = (window as unknown as Record<string, unknown>).__e2eInstanceMarker;
    return typeof value === 'string' ? value : null;
  });
}

/** Hex SHA-256 of the Yjs state vector-less full state update (Y.encodeStateAsUpdate). */
export async function getDigest(page: Page): Promise<string> {
  const digest = await page.evaluate(async () => {
    const hook = (window as unknown as { __collab?: CollabDebugHook }).__collab;
    if (!hook) throw new Error('window.__collab debug hook is not available');
    return hook.getStateDigest();
  });
  if (typeof digest !== 'string' || digest.length === 0) {
    throw new Error(`getDigest returned an unexpected value: ${String(digest)}`);
  }
  return digest;
}

export async function getText(page: Page): Promise<string> {
  const text = await page.evaluate(() => {
    const hook = (window as unknown as { __collab?: CollabDebugHook }).__collab;
    if (!hook) throw new Error('window.__collab debug hook is not available');
    return hook.getText();
  });
  if (typeof text !== 'string') {
    throw new Error(`getText returned an unexpected value: ${String(text)}`);
  }
  return text;
}

export async function getStatus(page: Page): Promise<ConnectionStatus | null> {
  return page.evaluate(() => {
    const hook = (window as unknown as { __collab?: CollabDebugHook }).__collab;
    return hook ? hook.getStatus() : null;
  });
}

export async function getAwarenessCount(page: Page): Promise<number> {
  const count = await page.evaluate(() => {
    const hook = (window as unknown as { __collab?: CollabDebugHook }).__collab;
    if (!hook) return 0;
    return hook.getAwarenessCount();
  });
  return typeof count === 'number' ? count : 0;
}

/** Simulates an offline partition at the Yjs provider level (assets/REST stay reachable). */
export async function setOffline(page: Page, offline: boolean): Promise<void> {
  await page.evaluate((value) => {
    const hook = (window as unknown as { __collab?: CollabDebugHook }).__collab;
    if (!hook) throw new Error('window.__collab debug hook is not available');
    hook.setOffline(value);
  }, offline);
}

/** Debug helper kept for ad-hoc diagnostics; not required by the specs. */
export async function isOffline(page: Page): Promise<boolean> {
  const hook = await debugHook(page);
  return hook ? hook.isOffline() : false;
}

/**
 * Waits until every Yjs update produced so far has been committed by y-indexeddb.
 * y-indexeddb writes each update in a readwrite IndexedDB transaction; a readonly
 * transaction created afterwards on the same object store is ordered after them
 * by the IndexedDB spec, so its completion proves the writes have landed on disk.
 */
export async function waitForLocalPersistence(page: Page, docId: string): Promise<void> {
  await page.evaluate(async (id) => {
    const name = `collab-doc-${id}`;
    const databases =
      typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    if (!databases.some((entry) => entry.name === name)) return;

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('indexedDB.open failed'));
    });
    try {
      if (!db.objectStoreNames.contains('updates')) return;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('updates', 'readonly');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB read failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB read aborted'));
        tx.objectStore('updates').count();
      });
    } finally {
      db.close();
    }
  }, docId);
}
