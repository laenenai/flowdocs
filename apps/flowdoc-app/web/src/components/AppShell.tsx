import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';

/**
 * The authenticated chrome: the FlowDoc brand, the signed-in user, the
 * sign-out action, and the routed page as children.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  const [logoutError, setLogoutError] = useState(false);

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
              <Link className="button button-small" to="/pdf">
                PDF review
              </Link>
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
                  void logout().catch(() => setLogoutError(true));
                }}
              >
                Sign out
              </button>
            </>
          ) : null}
        </div>
      </header>
      {logoutError ? (
        <div className="banner banner-error" role="alert">
          Could not sign out. Please try again.
        </div>
      ) : null}
      {children}
    </div>
  );
}
