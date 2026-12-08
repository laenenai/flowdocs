import { useAuth } from '../auth/AuthProvider';

/**
 * The unauthenticated page: one card, one button into the BFF's Dex flow.
 * login() gets no returnTo so it defaults to the current location, which
 * keeps deep links like /doc/:id working after the round trip.
 */
export function LoginPage() {
  const { login } = useAuth();

  return (
    <main className="login-page">
      <div className="login-card">
        <span className="brand-mark" aria-hidden="true">
          F
        </span>
        <h1>FlowDoc</h1>
        <p className="muted">Sign in to open your shared documents.</p>
        <button
          type="button"
          className="button button-primary"
          onClick={() => login()}
        >
          Sign in with Dex
        </button>
        <div className="login-credentials">
          <p>Demo credentials</p>
          <p>
            <code>demo@flowdoc.local</code> / <code>flowdoc-demo</code>
          </p>
        </div>
      </div>
    </main>
  );
}
