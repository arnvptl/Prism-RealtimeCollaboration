import { useCallback, useEffect, useState } from 'react';
import type { AuthResponse, DocumentSummary } from '@collab/shared';
import { ApiError, getDocument, me, setUnauthorizedHandler } from './api';
import {
  clearOpenDocId,
  clearSession,
  loadOpenDocId,
  loadSession,
  saveOpenDocId,
  saveSession,
  type Session,
} from './session';
import { AuthPage } from './components/AuthPage';
import { DocumentsPage } from './components/DocumentsPage';
import { DocumentEditor } from './components/DocumentEditor';

export function App() {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  // Only show the boot splash when there is a stored session that may reopen a document.
  const [booting, setBooting] = useState<boolean>(() => loadSession() !== null);
  const [activeDoc, setActiveDoc] = useState<DocumentSummary | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const forceSignOut = useCallback((notice: string | null) => {
    clearSession();
    clearOpenDocId();
    setSession(null);
    setActiveDoc(null);
    setAuthNotice(notice);
  }, []);

  // Any authenticated REST call that returns 401 signs the user out.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      forceSignOut('Your session has expired. Please sign in again.');
    });
    return () => setUnauthorizedHandler(null);
  }, [forceSignOut]);

  // On first load, validate the stored session and reopen the document that was open
  // before a reload (for example after restoring a snapshot).
  useEffect(() => {
    let cancelled = false;

    const boot = async () => {
      const stored = loadSession();
      if (!stored) {
        if (!cancelled) setBooting(false);
        return;
      }
      try {
        const user = await me(stored.token);
        if (cancelled) return;
        const refreshed: Session = { ...stored, user };
        saveSession(refreshed);
        setSession(refreshed);

        const openDocId = loadOpenDocId();
        if (openDocId) {
          try {
            const doc = await getDocument(refreshed.token, openDocId);
            if (!cancelled) setActiveDoc(doc);
          } catch (caught) {
            if (caught instanceof ApiError && caught.status === 401) {
              // The unauthorized handler already signed the user out.
              return;
            }
            // The document was deleted or access was revoked; fall back to the list.
            clearOpenDocId();
          }
        }
      } catch (caught) {
        if (!cancelled && caught instanceof ApiError && caught.status === 401) {
          clearOpenDocId();
        }
        // Network failures keep the locally stored session so the user can retry.
      } finally {
        if (!cancelled) setBooting(false);
      }
    };

    void boot();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleAuthenticated = useCallback((next: AuthResponse) => {
    saveSession(next);
    setSession(next);
    setActiveDoc(null);
    setAuthNotice(null);
  }, []);

  const handleLogout = useCallback(() => {
    forceSignOut(null);
  }, [forceSignOut]);

  const handleOpenDocument = useCallback((doc: DocumentSummary) => {
    saveOpenDocId(doc.id);
    setActiveDoc(doc);
  }, []);

  const handleBack = useCallback(() => {
    clearOpenDocId();
    setActiveDoc(null);
  }, []);

  const handleTitleUpdated = useCallback((updated: DocumentSummary) => {
    setActiveDoc((current) =>
      current && current.id === updated.id ? { ...current, ...updated } : current,
    );
  }, []);

  const handleWsAuthError = useCallback(
    (message: string) => {
      forceSignOut(message);
    },
    [forceSignOut],
  );

  if (booting) {
    return (
      <div className="app-loading" role="status" data-testid="app-loading">
        Loading your workspace…
      </div>
    );
  }

  if (!session) {
    return <AuthPage initialError={authNotice} onAuthenticated={handleAuthenticated} />;
  }

  if (activeDoc) {
    return (
      <DocumentEditor
        key={activeDoc.id}
        doc={activeDoc}
        session={session}
        onBack={handleBack}
        onAuthError={handleWsAuthError}
        onTitleUpdated={handleTitleUpdated}
      />
    );
  }

  return (
    <DocumentsPage
      session={session}
      onOpenDocument={handleOpenDocument}
      onLogout={handleLogout}
    />
  );
}
