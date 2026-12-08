// @vitest-environment jsdom
import {renderHook} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {
  resolveProviderToken,
} from './CollaborativeEditor';
import type {CollaborationSocket} from './collaborationSocket';
import {useCollaborationSession} from './useCollaborationSession';

const providerMock = vi.hoisted(() => {
  type ProviderOptions = {
    name?: string;
    token?: string;
    url?: string;
    websocketProvider?: unknown;
  };
  type ProviderInstance = {
    attach: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    options: ProviderOptions;
  };

  const instances: ProviderInstance[] = [];

  class MockHocuspocusProvider {
    readonly options: ProviderOptions;
    readonly attach = vi.fn();
    readonly connect = vi.fn();
    readonly destroy = vi.fn();

    constructor(options: ProviderOptions) {
      this.options = options;
      instances.push(this);
    }
  }

  return {instances, MockHocuspocusProvider};
});

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: providerMock.MockHocuspocusProvider,
}));

describe('useCollaborationSession token forwarding', () => {
  beforeEach(() => {
    providerMock.instances.length = 0;
  });

  it('passes a supplied token to HocuspocusProvider', () => {
    const {unmount} = renderHook(
      ({token}: {token: string | undefined}) =>
        useCollaborationSession('doc-1', 'ws://collab.test', token),
      {initialProps: {token: 'jwt-token-1'}},
    );

    expect(providerMock.instances).toHaveLength(1);
    expect(providerMock.instances[0]?.options.token).toBe('jwt-token-1');

    unmount();
    expect(providerMock.instances[0]?.destroy).toHaveBeenCalledTimes(1);
  });

  it('creates a new provider for a new token and destroys the old one', () => {
    const {rerender, unmount} = renderHook(
      ({token}: {token: string | undefined}) =>
        useCollaborationSession('doc-1', 'ws://collab.test', token),
      {initialProps: {token: 'jwt-token-1'}},
    );

    expect(providerMock.instances).toHaveLength(1);
    expect(providerMock.instances[0]?.options.token).toBe('jwt-token-1');

    rerender({token: 'jwt-token-2'});

    expect(providerMock.instances).toHaveLength(2);
    expect(providerMock.instances[0]?.destroy).toHaveBeenCalledTimes(1);
    expect(providerMock.instances[1]?.options.token).toBe('jwt-token-2');

    unmount();
    expect(providerMock.instances[1]?.destroy).toHaveBeenCalledTimes(1);
  });

  it('passes undefined when the token is omitted', () => {
    renderHook(() =>
      useCollaborationSession('doc-1', 'ws://collab.test', undefined),
    );

    expect(providerMock.instances).toHaveLength(1);
    expect(providerMock.instances[0]?.options).toHaveProperty('token');
    expect(providerMock.instances[0]?.options.token).toBeUndefined();
  });
});

describe('useCollaborationSession shared socket', () => {
  beforeEach(() => {
    providerMock.instances.length = 0;
  });

  it('attaches a provider to the supplied socket without connecting it', () => {
    const socket = {connect: vi.fn()} as unknown as CollaborationSocket;
    const {unmount} = renderHook(() =>
      useCollaborationSession(
        'doc-1',
        'ws://collab.test',
        'jwt-token-1',
        undefined,
        socket,
      ),
    );

    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0];
    expect(provider?.options.name).toBe('doc-1');
    expect(provider?.options.token).toBe('jwt-token-1');
    expect(provider?.options.url).toBeUndefined();
    expect(provider?.options.websocketProvider).toBe(socket);
    expect(provider?.attach).toHaveBeenCalledTimes(1);
    // The page's socket hook owns connecting; the session hook must not.
    expect(provider?.connect).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();

    unmount();
    expect(provider?.destroy).toHaveBeenCalledTimes(1);
  });

  it('keeps the URL-based provider when no socket is supplied', () => {
    const {unmount} = renderHook(() =>
      useCollaborationSession('doc-1', 'ws://collab.test', 'jwt-token-1'),
    );

    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0];
    expect(provider?.options.url).toBe('ws://collab.test');
    expect(provider?.options.name).toBe('doc-1');
    expect(provider?.options.websocketProvider).toBeUndefined();
    expect(provider?.attach).not.toHaveBeenCalled();

    unmount();
    expect(provider?.destroy).toHaveBeenCalledTimes(1);
  });

  it('keeps the URL-based provider when the socket is null', () => {
    const {unmount} = renderHook(() =>
      useCollaborationSession(
        'doc-1',
        'ws://collab.test',
        'jwt-token-1',
        undefined,
        null,
      ),
    );

    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0];
    expect(provider?.options.url).toBe('ws://collab.test');
    expect(provider?.options.websocketProvider).toBeUndefined();
    expect(provider?.attach).not.toHaveBeenCalled();

    unmount();
    expect(provider?.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('resolveProviderToken', () => {
  const user = {color: '#2563eb', id: 'user-1', name: 'Ada Lovelace'};

  it('uses a supplied access token instead of the dev actor JSON', () => {
    expect(resolveProviderToken('signed-jwt', user)).toBe('signed-jwt');
  });

  it('returns the dev actor JSON when the access token is omitted', () => {
    const token = resolveProviderToken(undefined, user);

    expect(token).toBe(
      JSON.stringify({
        id: 'user-1',
        name: 'Ada Lovelace',
        color: '#2563eb',
      }),
    );
    expect(JSON.parse(token as string)).toEqual({
      color: '#2563eb',
      id: 'user-1',
      name: 'Ada Lovelace',
    });
  });
});
