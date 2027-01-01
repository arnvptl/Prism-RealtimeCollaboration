import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  GRANTABLE_ROLES,
  canManage,
  type DocumentSummary,
  type GrantableRole,
  type PermissionEntry,
} from '@collab/shared';
import {
  getErrorMessage,
  grantPermission,
  listPermissions,
  revokePermission,
} from '../api';
import type { Session } from '../session';

interface SharePanelProps {
  doc: DocumentSummary;
  session: Session;
}

export function SharePanel({ doc, session }: SharePanelProps) {
  const canShare = canManage(doc.role);
  const [permissions, setPermissions] = useState<PermissionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<GrantableRole>('editor');
  const [submitting, setSubmitting] = useState(false);
  const [removingUserId, setRemovingUserId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await listPermissions(session.token, doc.id);
      setPermissions(next);
    } catch (caught) {
      setError(getErrorMessage(caught, 'Unable to load sharing settings.'));
    }
  }, [doc.id, session.token]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const next = await listPermissions(session.token, doc.id);
        if (!cancelled) {
          setPermissions(next);
          setError(null);
        }
      } catch (caught) {
        if (!cancelled) {
          setError(getErrorMessage(caught, 'Unable to load sharing settings.'));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [doc.id, session.token]);

  const handleGrant = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canShare || submitting) return;
    const cleanEmail = email.trim();
    if (!cleanEmail) {
      setError('Enter the email address of the person you want to invite.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await grantPermission(session.token, doc.id, { email: cleanEmail, role });
      setEmail('');
      await refresh();
    } catch (caught) {
      setError(getErrorMessage(caught, 'Unable to share the document with that user.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemove = async (entry: PermissionEntry) => {
    if (!canShare || busy) return;
    setBusy(true);
    setRemovingUserId(entry.userId);
    setError(null);
    try {
      await revokePermission(session.token, doc.id, entry.userId);
      await refresh();
    } catch (caught) {
      setError(getErrorMessage(caught, 'Unable to remove access for that user.'));
    } finally {
      setBusy(false);
      setRemovingUserId(null);
    }
  };

  return (
    <section className="side-panel" data-testid="share-panel" aria-label="Share document">
      <div className="side-panel-header">
        <div>
          <h2 className="side-panel-title">Share</h2>
          <p className="side-panel-subtitle">
            {canShare
              ? 'Invite people and choose whether they can edit or only view.'
              : 'People with access to this document.'}
          </p>
        </div>
      </div>

      {error && (
        <div className="alert alert-error" role="alert" data-testid="share-error">
          {error}
        </div>
      )}

      {canShare && (
        <form className="share-form" onSubmit={(event) => void handleGrant(event)} noValidate>
          <div className="field">
            <label className="field-label" htmlFor="share-email">
              Email address
            </label>
            <input
              id="share-email"
              className="input"
              type="email"
              placeholder="teammate@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              data-testid="share-email-input"
              autoComplete="off"
            />
          </div>
          <div className="share-form-row">
            <div className="field share-role-field">
              <label className="field-label" htmlFor="share-role">
                Role
              </label>
              <select
                id="share-role"
                className="input select"
                value={role}
                onChange={(event) => setRole(event.target.value as GrantableRole)}
                data-testid="share-role-select"
              >
                {GRANTABLE_ROLES.map((option) => (
                  <option key={option} value={option}>
                    {option === 'editor' ? 'Editor — can edit' : 'Viewer — can view'}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              className="button button-primary"
              data-testid="share-submit"
              disabled={submitting}
            >
              {submitting ? 'Sharing…' : 'Share'}
            </button>
          </div>
        </form>
      )}

      <div className="permission-list-wrapper">
        <h3 className="section-label">People with access</h3>
        {loading ? (
          <p className="muted" role="status">
            Loading access list…
          </p>
        ) : permissions.length === 0 ? (
          <p className="muted">Only you have access so far.</p>
        ) : (
          <ul className="permission-list">
            {permissions.map((entry) => (
              <li
                key={entry.userId}
                className="permission-row"
                data-testid="permission-row"
                data-user-id={entry.userId}
              >
                <div className="permission-identity">
                  <span className="permission-name">
                    {entry.displayName}
                    {entry.userId === session.user.id ? (
                      <span className="permission-you"> (you)</span>
                    ) : null}
                  </span>
                  <span className="permission-email">{entry.email}</span>
                </div>
                <div className="permission-actions">
                  <span className={`role-badge role-${entry.role}`}>
                    {entry.role === 'owner'
                      ? 'Owner'
                      : entry.role === 'editor'
                        ? 'Editor'
                        : 'Viewer'}
                  </span>
                  {canShare && entry.role !== 'owner' && (
                    <button
                      type="button"
                      className="button button-small button-danger-ghost"
                      data-testid="permission-remove"
                      onClick={() => void handleRemove(entry)}
                      disabled={busy}
                      aria-label={`Remove access for ${entry.displayName}`}
                    >
                      {removingUserId === entry.userId ? 'Removing…' : 'Remove'}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
