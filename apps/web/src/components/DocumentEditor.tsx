import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import type { Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Collaboration } from '@tiptap/extension-collaboration';
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';
import { WS_CLOSE, canWrite } from '@collab/shared';
import type { DocumentSummary } from '@collab/shared';
import { getErrorMessage, renameDocument } from '../api';
import { colorForUser } from '../colors';
import type { Session } from '../session';
import { HistoryDrawer } from './HistoryDrawer';
import { SharePanel } from './SharePanel';

export interface DocumentEditorProps {
  doc: DocumentSummary;
  session: Session;
  onBack: () => void;
  /** Called when the WebSocket is rejected with 4001 (invalid/expired JWT). */
  onAuthError: (message: string) => void;
  onTitleUpdated?: (doc: DocumentSummary) => void;
}

interface CollabResources {
  ydoc: Y.Doc;
  persistence: IndexeddbPersistence;
  provider: WebsocketProvider;
}

interface AccessError {
  status: 'unauthorized' | 'forbidden';
  message: string;
}

type ProviderStatus = 'connected' | 'connecting' | 'disconnected';

const STATUS_LABELS: Record<ConnectionStatus, string> = {
  connected: 'Connected',
  connecting: 'Connecting…',
  disconnected: 'Disconnected',
  offline: 'Offline',
  unauthorized: 'Unauthorized',
  forbidden: 'Forbidden',
};

/** Outbound cursor Awareness updates are throttled to 50 ms so presence stays lightweight. */
const CURSOR_AWARENESS_THROTTLE_MS = 50;

function wsBaseUrl(): string {
  const configured = (import.meta.env.VITE_WS_URL as string | undefined)?.replace(/\/$/, '');
  if (configured) return configured;
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${protocol}://${window.location.host}/ws`;
}

function persistenceName(docId: string): string {
  return `collab-doc-${docId}`;
}

function forceOfflineKey(docId: string): string {
  return `collab.forceOffline.${docId}`;
}

function readForceOffline(docId: string): boolean {
  try {
    return window.sessionStorage.getItem(forceOfflineKey(docId)) === '1';
  } catch {
    return false;
  }
}

function browserIsOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

interface EditorSurfaceProps {
  ydoc: Y.Doc;
  provider: WebsocketProvider;
  session: Session;
  editable: boolean;
  onEditorChange: (editor: Editor | null) => void;
}

/**
 * Rendered only after the Y.Doc and provider exist and IndexedDB has hydrated,
 * so Tiptap's Collaboration extension never seeds the fragment before local data loads.
 */
function EditorSurface({
  ydoc,
  provider,
  session,
  editable,
  onEditorChange,
}: EditorSurfaceProps) {
  const color = colorForUser(session.user.id);
  const displayName = session.user.displayName;

  const editor = useEditor(
    {
      editable,
      immediatelyRender: false,
      extensions: [
        // Yjs Collaboration ships its own undo manager; StarterKit's UndoRedo must stay off.
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: ydoc }),
        CollaborationCaret.configure({
          provider,
          user: { name: displayName, color },
          render: (user: Record<string, unknown>) => {
            const userColor = typeof user.color === 'string' ? user.color : color;
            const userName = typeof user.name === 'string' ? user.name : 'Anonymous';
            const cursor = document.createElement('span');
            cursor.classList.add('collaboration-carets__caret');
            cursor.style.borderColor = userColor;
            const label = document.createElement('div');
            label.classList.add('collaboration-carets__label');
            label.style.backgroundColor = userColor;
            label.textContent = userName;
            cursor.appendChild(label);
            return cursor;
          },
        }),
      ],
      editorProps: {
        attributes: {
          class: 'editor-content',
          'data-testid': 'editor-surface',
          'aria-label': 'Document editor',
        },
      },
    },
    [ydoc, provider, displayName, color],
  );

  useEffect(() => {
    onEditorChange(editor);
    return () => onEditorChange(null);
  }, [editor, onEditorChange]);

  useEffect(() => {
    if (editor && !editor.isDestroyed) {
      editor.setEditable(editable);
    }
  }, [editor, editable]);

  return <EditorContent editor={editor} />;
}

export function DocumentEditor({
  doc,
  session,
  onBack,
  onAuthError,
  onTitleUpdated,
}: DocumentEditorProps) {
  const writable = canWrite(doc.role);
  const initialOffline = readForceOffline(doc.id) || browserIsOffline();

  const [resources, setResources] = useState<CollabResources | null>(null);
  const [localReady, setLocalReady] = useState(false);
  const [status, setStatus] = useState<ConnectionStatus>(
    initialOffline ? 'offline' : 'connecting',
  );
  const [accessError, setAccessError] = useState<AccessError | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [title, setTitle] = useState(doc.title);
  const [savingTitle, setSavingTitle] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);

  const resourcesRef = useRef<CollabResources | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const savedTitleRef = useRef(doc.title);
  const offlineRef = useRef<boolean>(initialOffline);
  const serverStatusRef = useRef<ProviderStatus>(
    initialOffline ? 'disconnected' : 'connecting',
  );
  const accessErrorRef = useRef<'unauthorized' | 'forbidden' | null>(null);
  const resettingRef = useRef(false);
  const reloadTimerRef = useRef<number | null>(null);
  const applyOfflineRef = useRef<((offline: boolean) => void) | null>(null);
  const onAuthErrorRef = useRef(onAuthError);
  onAuthErrorRef.current = onAuthError;

  const computeStatus = useCallback((): ConnectionStatus => {
    if (offlineRef.current || browserIsOffline()) return 'offline';
    if (accessErrorRef.current) return accessErrorRef.current;
    return serverStatusRef.current;
  }, []);

  /** Drops all local document state, then reloads so the client re-syncs from the server. */
  const resetLocalDocument = useCallback(() => {
    if (resettingRef.current) return;
    resettingRef.current = true;
    if (reloadTimerRef.current !== null) {
      window.clearTimeout(reloadTimerRef.current);
      reloadTimerRef.current = null;
    }

    const current = resourcesRef.current;
    if (current) {
      try {
        current.provider.shouldConnect = false;
        current.provider.disconnect();
      } catch {
        // Best effort; the reload below is what guarantees a clean slate.
      }
      try {
        void current.persistence.clearData().catch(() => undefined);
      } catch {
        // ignore
      }
      try {
        current.ydoc.destroy();
      } catch {
        // ignore
      }
    }
    try {
      window.indexedDB?.deleteDatabase(persistenceName(doc.id));
    } catch {
      // ignore
    }

    // Deleting an IndexedDB database can be blocked by open connections; the reload
    // tears those connections down and lets the queued deletion complete.
    reloadTimerRef.current = window.setTimeout(() => {
      window.location.reload();
    }, 50);
  }, [doc.id]);

  const handleEditorChange = useCallback((editor: Editor | null) => {
    editorRef.current = editor;
  }, []);

  useEffect(() => {
    let disposed = false;
    const offlineKey = forceOfflineKey(doc.id);
    const startOffline = readForceOffline(doc.id) || browserIsOffline();

    offlineRef.current = startOffline;
    serverStatusRef.current = startOffline ? 'disconnected' : 'connecting';
    accessErrorRef.current = null;
    resettingRef.current = false;

    const ydoc = new Y.Doc();
    const persistence = new IndexeddbPersistence(persistenceName(doc.id), ydoc);
    const provider = new WebsocketProvider(wsBaseUrl(), doc.id, ydoc, {
      params: { token: session.token },
      connect: !startOffline,
    });

    // Throttle outbound local cursor Awareness updates to 50 ms: presence stays ephemeral and cheap.
    // Only the 'cursor' field is coalesced (leading + trailing, latest value wins);
    // 'user' and every other field pass straight through, and inbound updates are untouched.
    const awareness = provider.awareness;
    const rawSetLocalStateField = awareness.setLocalStateField.bind(awareness);
    let cursorThrottleTimer: number | null = null;
    let pendingCursorValue: unknown;
    let hasPendingCursor = false;
    let lastCursorEmitAt = Number.NEGATIVE_INFINITY;

    const emitCursorField = (): void => {
      hasPendingCursor = false;
      lastCursorEmitAt = Date.now();
      rawSetLocalStateField('cursor', pendingCursorValue);
    };

    const scheduleCursorFlush = (delayMs: number): void => {
      if (cursorThrottleTimer !== null) return;
      cursorThrottleTimer = window.setTimeout(() => {
        cursorThrottleTimer = null;
        if (disposed || !hasPendingCursor) return;
        const elapsed = Date.now() - lastCursorEmitAt;
        if (elapsed >= CURSOR_AWARENESS_THROTTLE_MS) {
          emitCursorField();
        } else {
          scheduleCursorFlush(CURSOR_AWARENESS_THROTTLE_MS - elapsed);
        }
      }, Math.max(0, delayMs));
    };

    const throttledSetLocalStateField = (field: string, value: unknown): void => {
      // After teardown, never touch the awareness/provider again.
      if (disposed) return;
      if (field !== 'cursor') {
        rawSetLocalStateField(field, value);
        return;
      }
      pendingCursorValue = value;
      hasPendingCursor = true;
      const elapsed = Date.now() - lastCursorEmitAt;
      if (elapsed >= CURSOR_AWARENESS_THROTTLE_MS) {
        // Leading edge: emit now and open a 50 ms cooldown window.
        emitCursorField();
        scheduleCursorFlush(CURSOR_AWARENESS_THROTTLE_MS);
      } else {
        // Inside the window: the trailing flush will emit the latest position.
        scheduleCursorFlush(CURSOR_AWARENESS_THROTTLE_MS - elapsed);
      }
    };
    awareness.setLocalStateField = throttledSetLocalStateField;

    const current: CollabResources = { ydoc, persistence, provider };
    resourcesRef.current = current;
    setResources(current);
    setLocalReady(false);
    setAccessError(null);

    const color = colorForUser(session.user.id);
    provider.awareness.setLocalStateField('user', {
      name: session.user.displayName,
      color,
    });

    // Wait for y-indexeddb hydration before Tiptap binds to the fragment.
    persistence.whenSynced
      .then(() => {
        if (!disposed) setLocalReady(true);
      })
      .catch(() => {
        if (!disposed) setLocalReady(true);
      });

    const recompute = () => {
      // While a restore/reset is in flight the page is about to reload; keep the last status.
      if (!disposed && !resettingRef.current) setStatus(computeStatus());
    };

    const handleStatus = (event: { status: ProviderStatus }) => {
      if (disposed) return;
      serverStatusRef.current = event.status;
      recompute();
    };

    const handleConnectionClose = (event: CloseEvent | null) => {
      if (disposed || !event) return;
      if (event.code === WS_CLOSE.DOCUMENT_RESTORED) {
        // A snapshot was restored (by this client or another one): discard local state.
        resetLocalDocument();
        return;
      }
      if (event.code === WS_CLOSE.UNAUTHORIZED || event.code === WS_CLOSE.FORBIDDEN) {
        const kind: 'unauthorized' | 'forbidden' =
          event.code === WS_CLOSE.UNAUTHORIZED ? 'unauthorized' : 'forbidden';
        accessErrorRef.current = kind;
        provider.shouldConnect = false;
        provider.disconnect();
        const message =
          kind === 'unauthorized'
            ? 'Your session is no longer valid. Please sign in again.'
            : 'You do not have access to this document.';
        setAccessError({ status: kind, message });
        recompute();
        if (kind === 'unauthorized') {
          onAuthErrorRef.current(message);
        }
        return;
      }
      // Any other close code: y-websocket reconnects automatically with backoff.
    };

    const handleNetworkChange = () => {
      if (!disposed) recompute();
    };

    provider.on('status', handleStatus);
    provider.on('connection-close', handleConnectionClose);
    window.addEventListener('online', handleNetworkChange);
    window.addEventListener('offline', handleNetworkChange);

    const applyOffline = (offline: boolean) => {
      if (disposed) return;
      offlineRef.current = offline;
      try {
        if (offline) window.sessionStorage.setItem(offlineKey, '1');
        else window.sessionStorage.removeItem(offlineKey);
      } catch {
        // ignore
      }
      try {
        if (offline) {
          provider.shouldConnect = false;
          provider.disconnect();
        } else {
          provider.shouldConnect = true;
          provider.connect();
        }
      } catch {
        // ignore
      }
      recompute();
    };
    applyOfflineRef.current = applyOffline;

    const hook: CollabDebugHook = {
      getDocId: () => doc.id,
      getText: () => {
        const editor = editorRef.current;
        if (editor) {
          try {
            return editor.getText();
          } catch {
            // Editor may be mid-destroy; fall back to the raw Yjs fragment.
          }
        }
        try {
          return ydoc.getXmlFragment('default').toString();
        } catch {
          return '';
        }
      },
      getStateDigest: async () => {
        const state = Y.encodeStateAsUpdate(ydoc);
        const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(state));
        return Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('');
      },
      getStatus: () => computeStatus(),
      setOffline: (offline: boolean) => applyOffline(offline),
      isOffline: () => offlineRef.current,
      getAwarenessCount: () => provider.awareness.getStates().size,
    };
    window.__collab = hook;
    recompute();

    return () => {
      disposed = true;
      // Teardown for the cursor-throttle wrapper: drop any pending trailing flush and
      // neutralize the wrapper so nothing can reach the provider after it is destroyed.
      if (cursorThrottleTimer !== null) {
        window.clearTimeout(cursorThrottleTimer);
        cursorThrottleTimer = null;
      }
      hasPendingCursor = false;
      if (awareness.setLocalStateField === throttledSetLocalStateField) {
        awareness.setLocalStateField = () => undefined;
      }
      provider.off('status', handleStatus);
      provider.off('connection-close', handleConnectionClose);
      window.removeEventListener('online', handleNetworkChange);
      window.removeEventListener('offline', handleNetworkChange);
      if (applyOfflineRef.current === applyOffline) applyOfflineRef.current = null;
      if (window.__collab === hook) delete window.__collab;
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
      if (resourcesRef.current === current) resourcesRef.current = null;
      editorRef.current = null;
      try {
        provider.destroy();
      } catch {
        // ignore
      }
      try {
        void persistence.destroy().catch(() => undefined);
      } catch {
        // ignore
      }
      try {
        ydoc.destroy();
      } catch {
        // ignore
      }
    };
  }, [
    doc.id,
    session.token,
    session.user.id,
    session.user.displayName,
    computeStatus,
    resetLocalDocument,
  ]);

  const handleSaveTitle = useCallback(async () => {
    if (!writable || savingTitle || resettingRef.current) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setTitle(savedTitleRef.current);
      setTitleError('Title cannot be empty.');
      return;
    }
    if (trimmed === savedTitleRef.current) {
      setTitle(trimmed);
      return;
    }
    setSavingTitle(true);
    setTitleError(null);
    try {
      const updated = await renameDocument(session.token, doc.id, trimmed);
      savedTitleRef.current = updated.title;
      setTitle(updated.title);
      onTitleUpdated?.(updated);
    } catch (caught) {
      setTitleError(getErrorMessage(caught, 'Unable to save the title.'));
    } finally {
      setSavingTitle(false);
    }
  }, [writable, savingTitle, title, session.token, doc.id, onTitleUpdated]);

  const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === 'Escape') {
      setTitle(savedTitleRef.current);
      setTitleError(null);
      event.currentTarget.blur();
    }
  };

  const handleToggleOffline = () => {
    applyOfflineRef.current?.(status !== 'offline');
  };

  const showEditor = !accessError && resources !== null && localReady;

  return (
    <div className="editor-page" data-testid="editor-page">
      <header className="topbar editor-topbar">
        <div className="editor-topbar-left">
          <button
            type="button"
            className="button button-ghost"
            data-testid="back-button"
            onClick={onBack}
          >
            <span aria-hidden="true">←</span> Back
          </button>
          <label className="sr-only" htmlFor="doc-title-input">
            Document title
          </label>
          <input
            id="doc-title-input"
            className="title-input"
            type="text"
            data-testid="doc-title-input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => void handleSaveTitle()}
            onKeyDown={handleTitleKeyDown}
            disabled={!writable}
            maxLength={200}
            placeholder="Untitled document"
            autoComplete="off"
          />
          {savingTitle && <span className="title-hint">Saving…</span>}
          {titleError && (
            <span className="title-error" role="alert" data-testid="title-error">
              {titleError}
            </span>
          )}
        </div>
        <div className="editor-topbar-right">
          <span
            className={`status-badge status-${status}`}
            data-testid="connection-status"
            data-status={status}
            role="status"
            aria-live="polite"
          >
            <span className="status-dot" aria-hidden="true" />
            {STATUS_LABELS[status]}
          </span>
          {!accessError && (
            <button
              type="button"
              className="button button-ghost"
              data-testid="offline-toggle"
              onClick={handleToggleOffline}
            >
              {status === 'offline' ? 'Reconnect' : 'Go offline'}
            </button>
          )}
          {!accessError && (
            <>
              <button
                type="button"
                className={`button button-ghost${shareOpen ? ' is-active' : ''}`}
                data-testid="share-button"
                aria-pressed={shareOpen}
                onClick={() => setShareOpen((open) => !open)}
              >
                Share
              </button>
              <button
                type="button"
                className={`button button-ghost${historyOpen ? ' is-active' : ''}`}
                data-testid="history-button"
                aria-pressed={historyOpen}
                onClick={() => setHistoryOpen((open) => !open)}
              >
                History
              </button>
            </>
          )}
        </div>
      </header>

      {accessError ? (
        <main className="editor-error-panel" data-testid="editor-error" role="alert">
          <div className="editor-error-card">
            <h1 className="editor-error-title">
              {accessError.status === 'unauthorized'
                ? 'Session expired'
                : 'Access denied'}
            </h1>
            <p className="editor-error-message">{accessError.message}</p>
            <button
              type="button"
              className="button button-primary"
              data-testid="editor-error-back"
              onClick={onBack}
            >
              Back to documents
            </button>
          </div>
        </main>
      ) : (
        <main className="editor-main">
          <div className="editor-column">
            <div className="editor-card">
              <div className="editor-wrapper" data-testid="editor">
                {showEditor && resources ? (
                  <EditorSurface
                    ydoc={resources.ydoc}
                    provider={resources.provider}
                    session={session}
                    editable={writable}
                    onEditorChange={handleEditorChange}
                  />
                ) : (
                  <div className="editor-loading" role="status">
                    Loading document…
                  </div>
                )}
              </div>
            </div>
            {!writable && (
              <p className="viewer-note" data-testid="viewer-note">
                You have view-only access to this document. Ask the owner for edit access to
                make changes.
              </p>
            )}
          </div>

          {(shareOpen || historyOpen) && (
            <aside className="side-panels">
              {shareOpen && <SharePanel doc={doc} session={session} />}
              {historyOpen && (
                <HistoryDrawer
                  doc={doc}
                  session={session}
                  onRestoreSuccess={resetLocalDocument}
                />
              )}
            </aside>
          )}
        </main>
      )}
    </div>
  );
}
