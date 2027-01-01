import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { DocumentSummary } from '@collab/shared';
import { createDocument, getErrorMessage, listDocuments } from '../api';
import type { Session } from '../session';

interface DocumentsPageProps {
  session: Session;
  onOpenDocument: (doc: DocumentSummary) => void;
  onLogout: () => void;
}

function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function DocumentsPage({ session, onOpenDocument, onLogout }: DocumentsPageProps) {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await listDocuments(session.token);
      setDocuments(next);
      setLoadError(null);
    } catch (caught) {
      setLoadError(getErrorMessage(caught, 'Unable to load your documents.'));
    } finally {
      setLoading(false);
    }
  }, [session.token]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const next = await listDocuments(session.token);
        if (cancelled) return;
        setDocuments(next);
        setLoadError(null);
      } catch (caught) {
        if (!cancelled) setLoadError(getErrorMessage(caught, 'Unable to load your documents.'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session.token]);

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creating) return;
    const cleanTitle = title.trim() || 'Untitled document';
    setCreating(true);
    setCreateError(null);
    try {
      await createDocument(session.token, { title: cleanTitle });
      setTitle('');
      // Reload from the server so ordering and roles match what the API returns.
      await refresh();
    } catch (caught) {
      setCreateError(getErrorMessage(caught, 'Unable to create the document.'));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="documents-page" data-testid="documents-page">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            C
          </span>
          <span className="brand-name">Collab Editor</span>
        </div>
        <div className="topbar-actions">
          <span className="user-chip" data-testid="current-user" title={session.user.email}>
            {session.user.displayName}
          </span>
          <button
            type="button"
            className="button button-ghost"
            data-testid="logout-button"
            onClick={onLogout}
          >
            Sign out
          </button>
        </div>
      </header>

      <main className="documents-main">
        <section className="documents-hero">
          <div>
            <h1 className="page-title">Your documents</h1>
            <p className="page-subtitle">
              Create a document or open an existing one to collaborate in real time.
            </p>
          </div>
          <form className="new-doc-form" onSubmit={(event) => void handleCreate(event)}>
            <label className="sr-only" htmlFor="new-doc-title">
              New document title
            </label>
            <input
              id="new-doc-title"
              className="input"
              type="text"
              placeholder="New document title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              data-testid="new-doc-title"
              maxLength={200}
            />
            <button
              type="submit"
              className="button button-primary"
              data-testid="create-doc-button"
              disabled={creating}
            >
              {creating ? 'Creating…' : 'New document'}
            </button>
          </form>
        </section>

        {createError && (
          <div className="alert alert-error" role="alert" data-testid="create-doc-error">
            {createError}
          </div>
        )}

        {loadError && (
          <div className="alert alert-error" role="alert" data-testid="documents-error">
            <span>{loadError}</span>
            <button
              type="button"
              className="button button-small button-ghost"
              onClick={() => {
                setLoading(true);
                void refresh();
              }}
            >
              Retry
            </button>
          </div>
        )}

        {loading ? (
          <div className="empty-state" role="status">
            Loading documents…
          </div>
        ) : documents.length === 0 ? (
          <div className="empty-state" data-testid="documents-empty">
            <h2>No documents yet</h2>
            <p>Create your first document above to start writing with your team.</p>
          </div>
        ) : (
          <ul className="doc-list" data-testid="doc-list">
            {documents.map((doc) => (
              <li key={doc.id} className="doc-list-item">
                <button
                  type="button"
                  className="doc-card"
                  data-testid="doc-item"
                  data-doc-id={doc.id}
                  onClick={() => onOpenDocument(doc)}
                >
                  <span className="doc-card-body">
                    <span className="doc-card-title">{doc.title}</span>
                    <span className="doc-card-meta">
                      Updated {formatUpdatedAt(doc.updatedAt)}
                    </span>
                  </span>
                  <span className={`role-badge role-${doc.role}`}>
                    {doc.role === 'owner' ? 'Owner' : doc.role === 'editor' ? 'Editor' : 'Viewer'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </main>
    </div>
  );
}
