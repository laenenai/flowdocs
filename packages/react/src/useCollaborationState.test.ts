// @vitest-environment jsdom
import {act, renderHook} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';

import {
  isTokenSyncUnauthorizedClose,
  TOKEN_SYNC_UNAUTHORIZED_REASON,
} from './tokenSyncClose';
import {deriveEditorStatus, useProviderStatus} from './useCollaborationState';
import type {CollaborationSession} from './useCollaborationSession';

describe('deriveEditorStatus', () => {
  it('reports disconnected when the socket is disconnected', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: false,
        socketStatus: 'disconnected',
        synced: false,
      }),
    ).toBe('disconnected');
  });

  it('reports connecting while the socket is connecting', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: false,
        socketStatus: 'connecting',
        synced: false,
      }),
    ).toBe('connecting');
  });

  it('does not report connected before the provider authenticates', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: false,
        socketStatus: 'connected',
        synced: false,
      }),
    ).toBe('connecting');
  });

  it('does not report connected before the first sync completes', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: true,
        socketStatus: 'connected',
        synced: false,
      }),
    ).toBe('connecting');
  });

  it('reports connected only for an open, authenticated, synced provider', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: false,
        authenticated: true,
        socketStatus: 'connected',
        synced: true,
      }),
    ).toBe('connected');
  });

  it('reports unauthorized after an authentication failure even while the socket is open', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: true,
        authenticated: false,
        socketStatus: 'connected',
        synced: false,
      }),
    ).toBe('unauthorized');
  });

  it('keeps reporting unauthorized until a later authentication succeeds', () => {
    expect(
      deriveEditorStatus({
        authenticationFailed: true,
        authenticated: false,
        socketStatus: 'disconnected',
        synced: false,
      }),
    ).toBe('unauthorized');
  });
});

describe('isTokenSyncUnauthorizedClose', () => {
  it('matches the server reason with close code 1000', () => {
    // The React package duplicates this literal; pin it so the two sides
    // cannot drift silently.
    expect(TOKEN_SYNC_UNAUTHORIZED_REASON).toBe('token-sync-unauthorized');
    expect(
      isTokenSyncUnauthorizedClose({
        code: 1000,
        reason: TOKEN_SYNC_UNAUTHORIZED_REASON,
      }),
    ).toBe(true);
  });

  it('does not match other reasons, other codes, or a missing event', () => {
    expect(
      isTokenSyncUnauthorizedClose({code: 1000, reason: 'provider_initiated'}),
    ).toBe(false);
    expect(
      isTokenSyncUnauthorizedClose({
        code: 4401,
        reason: TOKEN_SYNC_UNAUTHORIZED_REASON,
      }),
    ).toBe(false);
    expect(isTokenSyncUnauthorizedClose(undefined)).toBe(false);
    expect(isTokenSyncUnauthorizedClose(null)).toBe(false);
    expect(isTokenSyncUnauthorizedClose({})).toBe(false);
  });
});

type Listener = (payload?: unknown) => void;

function fakeSession(socketStatus: string) {
  const listeners = new Map<string, Set<Listener>>();
  const provider = {
    isAuthenticated: false,
    isSynced: false,
    configuration: {websocketProvider: {status: socketStatus}},
    on(event: string, listener: Listener): void {
      const registered = listeners.get(event) ?? new Set<Listener>();
      registered.add(listener);
      listeners.set(event, registered);
    },
    off(event: string, listener: Listener): void {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, payload?: unknown): void {
      for (const listener of listeners.get(event) ?? []) {
        listener(payload);
      }
    },
  };
  return {
    provider,
    session: {provider} as unknown as CollaborationSession,
  };
}

describe('useProviderStatus token-sync close', () => {
  it('reports unauthorized and a clear error when the refreshed token is rejected', () => {
    const {provider, session} = fakeSession('connected');
    const onError = vi.fn();
    const {result} = renderHook(() =>
      useProviderStatus(session, undefined, onError),
    );

    act(() => {
      provider.emit('close', {
        event: {code: 1000, reason: TOKEN_SYNC_UNAUTHORIZED_REASON},
      });
    });

    expect(result.current).toBe('unauthorized');
    expect(onError).toHaveBeenCalledTimes(1);
    const error = onError.mock.calls[0]?.[0];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'Collaboration authentication failed: the refreshed token was rejected.',
    );
  });

  it('keeps an ordinary code 1000 close benign', () => {
    const {provider, session} = fakeSession('connected');
    const onError = vi.fn();
    const {result} = renderHook(() =>
      useProviderStatus(session, undefined, onError),
    );

    act(() => {
      provider.emit('close', {
        event: {code: 1000, reason: 'provider_initiated'},
      });
    });

    expect(result.current).toBe('connecting');
    expect(onError).not.toHaveBeenCalled();
  });
});
