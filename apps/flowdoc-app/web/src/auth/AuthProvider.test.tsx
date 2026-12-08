// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AuthProvider, loginURL, useAuth } from './AuthProvider';
import { redirectTo } from './redirect';

// login() navigates the whole page to the BFF's login endpoint. The seam
// lives in ./redirect so this file can swap it for a mock instead of
// triggering jsdom's "not implemented: navigation" error.
vi.mock('./redirect', () => ({ redirectTo: vi.fn() }));

const fetchMock = vi.fn();

const ada = {
  id: 'u1',
  name: 'Ada',
  email: 'ada@example.com',
  color: '#2563eb',
};

/** A minimal Response stand-in: the provider only reads ok and json(). */
function sessionResponse(payload: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

function AuthProbe({
  onLogout,
}: {
  onLogout?: (pending: Promise<void>) => void;
}) {
  const { loading, user, login, logout } = useAuth();
  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="user">{user ? `${user.id}:${user.name}` : 'none'}</span>
      <button type="button" onClick={() => login()}>
        login-default
      </button>
      <button type="button" onClick={() => login('/doc/abc?x=1')}>
        login-explicit
      </button>
      <button
        type="button"
        onClick={() => {
          const pending = logout();
          if (onLogout) onLogout(pending);
          else void pending;
        }}
      >
        logout
      </button>
    </div>
  );
}

function renderApp(onLogout?: (pending: Promise<void>) => void) {
  return render(
    <MemoryRouter initialEntries={['/away']}>
      <AuthProvider>
        <AuthProbe onLogout={onLogout} />
      </AuthProvider>
      <Routes>
        <Route path="/" element={<div data-testid="home">home</div>} />
        <Route path="/away" element={<div data-testid="away">away</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('AuthProvider session loading', () => {
  it('fetches /bff/session and exposes the user after loading', async () => {
    fetchMock.mockResolvedValue(
      sessionResponse({ authenticated: true, user: ada }),
    );

    renderApp();

    // The provider starts in the loading state, before the fetch resolves.
    expect(screen.getByTestId('loading').textContent).toBe('true');
    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });
    expect(screen.getByTestId('user').textContent).toBe('u1:Ada');
    expect(fetchMock).toHaveBeenCalledWith(
      '/bff/session',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('keeps the user null when the session says unauthenticated', async () => {
    fetchMock.mockResolvedValue(sessionResponse({ authenticated: false }));

    renderApp();

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });
    expect(screen.getByTestId('user').textContent).toBe('none');
  });

  it('leaves the user null when the session request answers a non-2xx status', async () => {
    fetchMock.mockResolvedValue(sessionResponse({ error: 'boom' }, false, 500));

    renderApp();

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });
    expect(screen.getByTestId('user').textContent).toBe('none');
  });

  it('leaves the user null when the session request rejects', async () => {
    fetchMock.mockRejectedValue(new TypeError('network down'));

    renderApp();

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
    });
    expect(screen.getByTestId('user').textContent).toBe('none');
  });
});

describe('loginURL', () => {
  it('builds the BFF login URL with the return path encoded', () => {
    expect(loginURL('/')).toBe('/bff/login?returnTo=%2F');
    expect(loginURL('/doc/abc?x=1#frag')).toBe(
      '/bff/login?returnTo=%2Fdoc%2Fabc%3Fx%3D1%23frag',
    );
  });
});

describe('login', () => {
  it('redirects to the login URL for an explicit returnTo', () => {
    fetchMock.mockResolvedValue(sessionResponse({ authenticated: false }));

    renderApp();
    fireEvent.click(screen.getByText('login-explicit'));

    expect(redirectTo).toHaveBeenCalledTimes(1);
    expect(redirectTo).toHaveBeenCalledWith(
      '/bff/login?returnTo=%2Fdoc%2Fabc%3Fx%3D1',
    );
  });

  it('defaults the returnTo to the current location', () => {
    fetchMock.mockResolvedValue(sessionResponse({ authenticated: false }));
    window.history.replaceState(null, '', '/doc/abc?x=1#frag');

    renderApp();
    fireEvent.click(screen.getByText('login-default'));

    expect(redirectTo).toHaveBeenCalledWith(
      '/bff/login?returnTo=%2Fdoc%2Fabc%3Fx%3D1%23frag',
    );
  });
});

describe('logout', () => {
  it('POSTs /bff/logout, clears the user, and navigates to /', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
      String(input) === '/bff/logout'
        ? { ok: true, status: 204 }
        : sessionResponse({ authenticated: true, user: ada }),
    );

    renderApp();

    await waitFor(() => {
      expect(screen.getByTestId('user').textContent).toBe('u1:Ada');
    });

    fireEvent.click(screen.getByText('logout'));

    await waitFor(() => {
      expect(screen.getByTestId('user').textContent).toBe('none');
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/bff/logout',
      expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
    );
    // logout() navigates with the router, so the "/" route is what renders.
    expect(screen.getByTestId('home')).toBeTruthy();
    expect(screen.queryByTestId('away')).toBeNull();
  });

  it('rejects a non-2xx response and leaves the user signed in', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
      String(input) === '/bff/logout'
        ? { ok: false, status: 500 }
        : sessionResponse({ authenticated: true, user: ada }),
    );
    let pendingLogout: Promise<void> | undefined;
    renderApp((pending) => {
      pendingLogout = pending;
    });

    await waitFor(() => {
      expect(screen.getByTestId('user').textContent).toBe('u1:Ada');
    });
    fireEvent.click(screen.getByText('logout'));

    await expect(pendingLogout).rejects.toThrow('/bff/logout failed with 500');
    expect(screen.getByTestId('user').textContent).toBe('u1:Ada');
    expect(screen.getByTestId('away')).toBeTruthy();
    expect(screen.queryByTestId('home')).toBeNull();
  });
});
