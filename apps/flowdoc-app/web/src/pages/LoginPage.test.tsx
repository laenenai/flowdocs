// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { LoginPage } from './LoginPage';

// The page only needs the auth context value, so useAuth is swapped for a
// mock instead of stubbing fetch and waiting on the real provider.
vi.mock('../auth/AuthProvider', () => ({ useAuth: vi.fn() }));

const loginMock = vi.fn();

beforeEach(() => {
  vi.mocked(useAuth).mockReturnValue({
    loading: false,
    user: null,
    login: loginMock,
    logout: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderLoginPage() {
  return render(
    <MemoryRouter>
      <LoginPage />
    </MemoryRouter>,
  );
}

describe('LoginPage', () => {
  it('shows the demo credentials', () => {
    renderLoginPage();

    expect(screen.getByText('demo@flowdoc.local')).toBeTruthy();
    expect(screen.getByText('flowdoc-demo')).toBeTruthy();
  });

  it('starts the Dex login flow when the sign-in button is clicked', () => {
    renderLoginPage();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Dex' }));

    expect(loginMock).toHaveBeenCalledTimes(1);
  });
});
