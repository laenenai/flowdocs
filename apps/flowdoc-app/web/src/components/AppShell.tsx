import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';

/**
 * The authenticated chrome: the FlowDoc brand, the signed-in user, the
 * sign-out action, and the routed page as children.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();

  return (
    <div className="app-shell">
      <header className="site-header">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true">
            F
          </span>
          <span className="brand-copy">
            <span className="brand-name">FlowDoc</span>
            <span className="brand-tagline">Collaborative documents</span>
          </span>
        </Link>
        <div className="header-actions">
          {user ? (
            <>
              <span className="user-chip" title={user.email}>
                <span
                  className="user-dot"
                  style={{ backgroundColor: user.color }}
                  aria-hidden="true"
                />
                <span className="user-name">{user.name}</span>
              </span>
              <button
                type="button"
                className="button"
                onClick={() => {
                  // The BFF's logout is idempotent: a failed POST just means
                  // the session cookie is already gone, so swallow the
                  // rejection instead of leaving it unhandled.
                  void logout().catch(() => undefined);
                }}
              >
                Sign out
              </button>
            </>
          ) : null}
        </div>
      </header>
      {children}
    </div>
  );
}
