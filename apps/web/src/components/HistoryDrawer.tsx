import { useEffect, useRef, useState } from 'react';
import { canRestore, type DocumentSummary, type SnapshotMeta } from '@collab/shared';
import { getErrorMessage, listSnapshots, restoreSnapshot } from '../api';
import type { Session } from '../session';

interface HistoryDrawerProps {
  doc: DocumentSummary;
  session: Session;
  /** Called after a snapshot was restored: the editor clears local state and reloads. */
  onRestoreSuccess: () => void;
}

const REFRESH_INTERVAL_MS = 1500;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function HistoryDrawer({ doc, session, onRestoreSuccess }: HistoryDrawerProps) {
  const allowedToRestore = canRestore(doc.role);
  const [snapshots, setSnapshots] = useState<SnapshotMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
  const restoringRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;

    const load = async (initial: boolean) => {
      if (inFlight || restoringRef.current) return;
      inFlight = true;
      try {
        const next = await listSnapshots(session.token, doc.id);
        if (cancelled) return;
        setSnapshots(next);
        setLoadError(null);
      } catch (caught) {
        if (cancelled) return;
        // Initial failures are surfaced; transient polling errors keep the last good list.
        if (initial) setLoadError(getErrorMessage(caught, 'Unable to load version history.'));
      } finally {
        inFlight = false;
        if (!cancelled && initial) setLoading(false);
      }
    };

    void load(true);
    const timer = window.setInterval(() => {
      void load(false);
    }, REFRESH_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [doc.id, session.token]);

  const handleRestore = async (version: number) => {
    if (!allowedToRestore || restoringRef.current) return;
    restoringRef.current = true;
    setRestoringVersion(version);
    setRestoreError(null);
    try {
      await restoreSnapshot(session.token, doc.id, version);
      // Keep the restoring state visible; the parent disconnects, clears IndexedDB and reloads.
      onRestoreSuccess();
    } catch (caught) {
      restoringRef.current = false;
      setRestoringVersion(null);
      setRestoreError(
        getErrorMessage(caught, 'Unable to restore that version. Please try again.'),
      );
    }
  };

  const bannerError = restoreError ?? loadError;

  return (
    <section className="side-panel" data-testid="history-drawer" aria-label="Version history">
      <div className="side-panel-header">
        <div>
          <h2 className="side-panel-title">Version history</h2>
          <p className="side-panel-subtitle">
            Snapshots are created automatically as the document is edited.
          </p>
        </div>
      </div>

      {bannerError && (
        <div className="alert alert-error" role="alert" data-testid="history-error">
          {bannerError}
        </div>
      )}

      {restoringVersion !== null && (
        <div className="alert alert-info" role="status" data-testid="history-restoring">
          Restoring v{restoringVersion}… The document will reload momentarily.
        </div>
      )}

      {loading ? (
        <p className="muted" role="status">
          Loading snapshots…
        </p>
      ) : snapshots.length === 0 ? (
        <p className="muted" data-testid="history-empty">
          No snapshots yet. They appear here once enough edits have been made.
        </p>
      ) : (
        <ul className="snapshot-list">
          {snapshots.map((snapshot) => {
            const isRestoringThis = restoringVersion === snapshot.version;
            return (
              <li
                key={snapshot.id}
                className="snapshot-row"
                data-testid="snapshot-row"
                data-version={snapshot.version}
              >
                <div className="snapshot-main">
                  <div className="snapshot-heading">
                    <span className="snapshot-version">v{snapshot.version}</span>
                    {Boolean(snapshot.restoredFrom) && (
                      <span className="badge badge-restored">restored</span>
                    )}
                  </div>
                  <span className="snapshot-time">{formatTimestamp(snapshot.createdAt)}</span>
                  <span className="snapshot-meta">
                    {snapshot.updateCount} {snapshot.updateCount === 1 ? 'update' : 'updates'} ·{' '}
                    {formatBytes(snapshot.byteSize)}
                  </span>
                </div>
                {allowedToRestore && (
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    data-testid="restore-button"
                    onClick={() => void handleRestore(snapshot.version)}
                    disabled={restoringVersion !== null}
                    aria-label={`Restore version ${snapshot.version}`}
                  >
                    {isRestoringThis ? 'Restoring…' : 'Restore'}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
