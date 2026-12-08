import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { redirectTo } from './redirect';

/** The user the BFF reports in /bff/session. */
export type SessionUser = {
  id: string;
  name: string;
  email: string;
  color: string;
};

export type AuthContextValue = {
  /** True until the first /bff/session answer settles. */
  loading: boolean;
  /** The signed-in user, or null while loading or signed out. */
  user: SessionUser | null;
  /** Sends the browser to the BFF login flow, coming back to returnTo. */
  login: (returnTo?: string) => void;
  /** Ends the BFF session and returns to the documents page. */
  logout: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

/** The wire shape of GET /bff/session. */
type SessionResponse = {
  authenticated: boolean;
  user?: SessionUser;
};

/** Builds the URL that starts the BFF login flow for a site-relative path. */
export function loginURL(returnTo: string): string {
  return `/bff/login?returnTo=${encodeURIComponent(returnTo)}`;
}

function currentLocationPath(): string {
  return (
    window.location.pathname + window.location.search + window.location.hash
  );
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState<SessionUser | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;

    fetch('/bff/session', { credentials: 'same-origin' })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`/bff/session failed with ${response.status}`);
        }
        return response.json() as Promise<SessionResponse>;
      })
      .then((session) => {
        if (cancelled) return;
        setUser(session.authenticated && session.user ? session.user : null);
      })
      .catch(() => {
        // A missing, broken, or unreachable session answer means the
        // browser is simply not signed in as far as the app is concerned.
        if (cancelled) return;
        setUser(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback((returnTo?: string) => {
    redirectTo(loginURL(returnTo ?? currentLocationPath()));
  }, []);

  const logout = useCallback(async () => {
    const response = await fetch('/bff/logout', {
      method: 'POST',
      credentials: 'same-origin',
    });
    if (!response.ok) {
      throw new Error(`/bff/logout failed with ${response.status}`);
    }
    setUser(null);
    navigate('/');
  }, [navigate]);

  const value = useMemo(
    () => ({ loading, user, login, logout }),
    [loading, user, login, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
