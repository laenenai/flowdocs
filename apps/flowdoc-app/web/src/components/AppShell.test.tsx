// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { AppShell } from './AppShell';

vi.mock('../auth/AuthProvider', () => ({ useAuth: vi.fn() }));

const useAuthMock = vi.mocked(useAuth);
const logoutMock = vi.fn();

beforeEach(() => {
  logoutMock.mockReset();
  useAuthMock.mockReturnValue({
    loading: false,
    user: {
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.com',
      color: '#2563eb',
    },
    login: vi.fn(),
    logout: logoutMock,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AppShell logout', () => {
  it('shows an error and keeps the user signed in when logout fails', async () => {
    logoutMock.mockRejectedValue(new Error('/bff/logout failed with 500'));
    render(
      <MemoryRouter>
        <AppShell>
          <div>Documents</div>
        </AppShell>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not sign out');
    expect(screen.getByText('Ada')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });
});
