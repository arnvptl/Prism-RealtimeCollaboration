import { useEffect, useState, type FormEvent } from 'react';
import type { AuthResponse } from '@collab/shared';
import { getErrorMessage, login, register } from '../api';

interface AuthPageProps {
  initialError?: string | null;
  onAuthenticated: (session: AuthResponse) => void;
}

type AuthMode = 'login' | 'register';

export function AuthPage({ initialError = null, onAuthenticated }: AuthPageProps) {
  const [mode, setMode] = useState<AuthMode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  useEffect(() => {
    if (initialError) setError(initialError);
  }, [initialError]);

  const switchMode = (next: AuthMode) => {
    if (next === mode) return;
    setMode(next);
    setError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Email is required.');
      return;
    }
    if (!password) {
      setError('Password is required.');
      return;
    }
    if (mode === 'register') {
      if (password.length < 8) {
        setError('Password must be at least 8 characters.');
        return;
      }
      if (!displayName.trim()) {
        setError('Display name is required.');
        return;
      }
    }

    setSubmitting(true);
    setError(null);
    try {
      let result: AuthResponse;
      if (mode === 'register') {
        result = await register({
          email: trimmedEmail,
          password,
          displayName: displayName.trim(),
        });
        if (!result || typeof result.token !== 'string') {
          // Defensive fallback for backends that do not auto-login after registration.
          result = await login({ email: trimmedEmail, password });
        }
      } else {
        result = await login({ email: trimmedEmail, password });
      }
      onAuthenticated(result);
    } catch (caught) {
      setError(getErrorMessage(caught, 'Authentication failed. Please try again.'));
    } finally {
      setSubmitting(false);
    }
  };

  const isRegister = mode === 'register';

  return (
    <div className="auth-page" data-testid="auth-page">
      <div className="auth-card">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            C
          </span>
          <span className="brand-name">Collab Editor</span>
        </div>
        <h1 className="auth-title">{isRegister ? 'Create your account' : 'Welcome back'}</h1>
        <p className="auth-subtitle">
          {isRegister
            ? 'Start writing and collaborating in real time.'
            : 'Sign in to open your documents and keep collaborating.'}
        </p>

        <div className="segmented" role="tablist" aria-label="Authentication mode">
          <button
            type="button"
            role="tab"
            aria-selected={!isRegister}
            className={`segmented-option${!isRegister ? ' is-active' : ''}`}
            data-testid="show-login"
            onClick={() => switchMode('login')}
          >
            Log in
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isRegister}
            className={`segmented-option${isRegister ? ' is-active' : ''}`}
            data-testid="show-register"
            onClick={() => switchMode('register')}
          >
            Create account
          </button>
        </div>

        {error && (
          <div className="alert alert-error" role="alert" data-testid="auth-error">
            {error}
          </div>
        )}

        <form className="form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          {isRegister && (
            <div className="field">
              <label className="field-label" htmlFor="auth-display-name">
                Display name
              </label>
              <input
                id="auth-display-name"
                className="input"
                type="text"
                name="displayName"
                autoComplete="name"
                placeholder="Ada Lovelace"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                data-testid="display-name-input"
                maxLength={80}
                required
              />
            </div>
          )}
          <div className="field">
            <label className="field-label" htmlFor="auth-email">
              Email
            </label>
            <input
              id="auth-email"
              className="input"
              type="email"
              name="email"
              autoComplete="email"
              placeholder="you@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              data-testid="email-input"
              required
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="auth-password">
              Password
            </label>
            <input
              id="auth-password"
              className="input"
              type="password"
              name="password"
              autoComplete={isRegister ? 'new-password' : 'current-password'}
              placeholder={isRegister ? 'At least 8 characters' : 'Your password'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              data-testid="password-input"
              required
            />
          </div>
          <button
            type="submit"
            className="button button-primary button-block"
            data-testid="auth-submit"
            disabled={submitting}
          >
            {submitting ? 'Please wait…' : isRegister ? 'Create account' : 'Log in'}
          </button>
        </form>
      </div>
    </div>
  );
}
