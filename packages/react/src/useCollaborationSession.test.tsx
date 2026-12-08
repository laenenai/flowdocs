// @vitest-environment jsdom
import {act, renderHook} from '@testing-library/react';
import {StrictMode} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Awareness} from 'y-protocols/awareness';
import * as Y from 'yjs';

import {
  resolveProviderToken,
} from './CollaborativeEditor';
import type {CollaborationSocket} from './collaborationSocket';
import {useCollaborationSession} from './useCollaborationSession';

type TokenOption = string | (() => string | undefined) | undefined;

const providerMock = vi.hoisted(() => {
  type ProviderOptions = {
    name?: string;
    token?: TokenOption;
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
  const failures: {attach: Error | null; construct: Error | null} = {
    attach: null,
    construct: null,
  };

  class MockHocuspocusProvider {
    readonly options: ProviderOptions;
    readonly attach = vi.fn(() => {
      if (failures.attach !== null) {
        throw failures.attach;
      }
    });
    readonly connect = vi.fn();
    readonly destroy = vi.fn(() => {
      const socket = this.options.websocketProvider as
        | {detach?: (provider: MockHocuspocusProvider) => void}
        | undefined;
      socket?.detach?.(this);
    });

    constructor(options: ProviderOptions) {
      if (failures.construct !== null) {
        throw failures.construct;
      }
      this.options = options;
      instances.push(this);
    }

    get effectiveName(): string {
      return this.options.name ?? '';
    }
  }

  return {instances, failures, MockHocuspocusProvider};
});

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: providerMock.MockHocuspocusProvider,
}));

beforeEach(() => {
  providerMock.failures.attach = null;
  providerMock.failures.construct = null;
});

function readToken(option: TokenOption): string | undefined {
  return typeof option === 'function' ? option() : option;
}

/**
 * The session hook defers provider creation by one macrotask, so every
 * test that expects a provider has to advance the fake clock far enough
 * for that timer to fire. The state update happens inside the timer, so
 * the advancement itself must run inside `act`.
 */
function flushProviderCreation(): void {
  act(() => {
    vi.advanceTimersByTime(0);
  });
}

describe('useCollaborationSession deferred creation', () => {
  beforeEach(() => {
    providerMock.instances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns no session before the deferred macrotask fires', () => {
    const {result} = renderHook(() =>
      useCollaborationSession('doc-1', 'ws://collab.test'),
    );

    expect(result.current.session).toBeNull();
    expect(providerMock.instances).toHaveLength(0);
  });

  it('creates exactly one attached provider under StrictMode', () => {
    const socket = {connect: vi.fn()} as unknown as CollaborationSocket;
    const {unmount} = renderHook(
      () =>
        useCollaborationSession(
          'doc-1',
          'ws://collab.test',
          'jwt-token-1',
          undefined,
          socket,
        ),
      // Passing StrictMode itself (not a component that renders it) makes
      // React run the real mount/unmount/mount cycle in the dev build.
      {wrapper: StrictMode},
    );

    // StrictMode has already mounted, discarded, and re-mounted the
    // effect. The discarded mount must not have constructed a provider.
    expect(providerMock.instances).toHaveLength(0);

    flushProviderCreation();

    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0];
    expect(provider?.options.name).toBe('doc-1');
    expect(provider?.options.websocketProvider).toBe(socket);
    expect(provider?.attach).toHaveBeenCalledTimes(1);
    expect(provider?.connect).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();

    unmount();
    expect(provider?.destroy).toHaveBeenCalledTimes(1);
  });

  it('does not create a provider when unmounted before the macrotask fires', () => {
    const {unmount} = renderHook(() =>
      useCollaborationSession('doc-1', 'ws://collab.test'),
    );

    unmount();
    flushProviderCreation();

    expect(providerMock.instances).toHaveLength(0);
  });
});

describe('useCollaborationSession token forwarding', () => {
  beforeEach(() => {
    providerMock.instances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes a supplied token to HocuspocusProvider', () => {
    const {unmount} = renderHook(
      ({token}: {token: string | undefined}) =>
        useCollaborationSession('doc-1', 'ws://collab.test', token),
      {initialProps: {token: 'jwt-token-1'}},
    );

    flushProviderCreation();

    expect(providerMock.instances).toHaveLength(1);
    expect(typeof providerMock.instances[0]?.options.token).toBe('function');
    expect(readToken(providerMock.instances[0]?.options.token)).toBe(
      'jwt-token-1',
    );

    unmount();
    expect(providerMock.instances[0]?.destroy).toHaveBeenCalledTimes(1);
  });

  it('keeps the same provider when the token changes', () => {
    const socket = {connect: vi.fn()} as unknown as CollaborationSocket;
    const {rerender, unmount} = renderHook(
      ({token}: {token: string | undefined}) =>
        useCollaborationSession(
          'doc-1',
          'ws://collab.test',
          token,
          undefined,
          socket,
        ),
      {initialProps: {token: 'jwt-token-1'}},
    );

    flushProviderCreation();

    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0];
    expect(readToken(provider?.options.token)).toBe('jwt-token-1');
    expect(provider?.attach).toHaveBeenCalledTimes(1);

    rerender({token: 'jwt-token-2'});

    // A token refresh must not recreate the provider; Hocuspocus re-reads
    // the token through the getter when it needs it.
    expect(providerMock.instances).toHaveLength(1);
    expect(providerMock.instances[0]).toBe(provider);
    expect(provider?.attach).toHaveBeenCalledTimes(1);
    expect(readToken(provider?.options.token)).toBe('jwt-token-2');

    unmount();
    expect(provider?.destroy).toHaveBeenCalledTimes(1);
  });

  it('passes an empty token when the token is omitted', () => {
    renderHook(() =>
      useCollaborationSession('doc-1', 'ws://collab.test', undefined),
    );

    flushProviderCreation();

    expect(providerMock.instances).toHaveLength(1);
    expect(providerMock.instances[0]?.options).toHaveProperty('token');
    // Hocuspocus sends the same empty token for '' as it previously did for
    // a missing `token` option (it normalizes with `token ?? ""`).
    expect(readToken(providerMock.instances[0]?.options.token)).toBe('');
  });
});

describe('useCollaborationSession shared socket', () => {
  beforeEach(() => {
    providerMock.instances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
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

    flushProviderCreation();

    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0];
    expect(provider?.options.name).toBe('doc-1');
    expect(readToken(provider?.options.token)).toBe('jwt-token-1');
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

    flushProviderCreation();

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

    flushProviderCreation();

    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0];
    expect(provider?.options.url).toBe('ws://collab.test');
    expect(provider?.options.websocketProvider).toBeUndefined();
    expect(provider?.attach).not.toHaveBeenCalled();

    unmount();
    expect(provider?.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('useCollaborationSession construction failure cleanup', () => {
  beforeEach(() => {
    providerMock.instances.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('destroys the document and awareness when provider construction fails', () => {
    const destroyAwareness = vi.spyOn(Awareness.prototype, 'destroy');
    const destroyDoc = vi.spyOn(Y.Doc.prototype, 'destroy');
    providerMock.failures.construct = new Error('constructor failed');

    const {result, unmount} = renderHook(() =>
      useCollaborationSession('doc-1', 'ws://collab.test'),
    );
    flushProviderCreation();

    expect(result.current.session).toBeNull();
    expect(result.current.error?.message).toBe('constructor failed');
    expect(providerMock.instances).toHaveLength(0);
    expect(destroyAwareness).toHaveBeenCalled();
    expect(destroyDoc).toHaveBeenCalledTimes(1);
    const awarenessDestroyCalls = destroyAwareness.mock.calls.length;

    unmount();
    expect(destroyAwareness).toHaveBeenCalledTimes(awarenessDestroyCalls);
    expect(destroyDoc).toHaveBeenCalledTimes(1);
  });

  it('destroys a failed attachment without detaching a pre-existing provider', () => {
    const destroyAwareness = vi.spyOn(Awareness.prototype, 'destroy');
    const destroyDoc = vi.spyOn(Y.Doc.prototype, 'destroy');
    const preExisting = {name: 'doc-1'};
    const providerMap = new Map<string, unknown>([['doc-1', preExisting]]);
    const socket = {
      configuration: {providerMap},
      connect: vi.fn(),
      destroy: vi.fn(),
      detach: vi.fn(() => {
        socket.configuration.providerMap.delete('doc-1');
      }),
    } as unknown as CollaborationSocket;
    providerMock.failures.attach = new Error('attachment failed');

    const {result, unmount} = renderHook(() =>
      useCollaborationSession(
        'doc-1',
        'ws://collab.test',
        undefined,
        undefined,
        socket,
      ),
    );
    flushProviderCreation();

    expect(result.current.session).toBeNull();
    expect(result.current.error?.message).toBe('attachment failed');
    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0];
    expect(provider?.destroy).toHaveBeenCalledTimes(1);
    expect(socket.detach).toHaveBeenCalledWith(provider);
    expect(providerMap.get('doc-1')).toBe(preExisting);
    expect(destroyAwareness).toHaveBeenCalled();
    expect(destroyDoc).toHaveBeenCalledTimes(1);
    expect(socket.destroy).not.toHaveBeenCalled();
    const awarenessDestroyCalls = destroyAwareness.mock.calls.length;

    unmount();
    expect(provider?.destroy).toHaveBeenCalledTimes(1);
    expect(destroyAwareness).toHaveBeenCalledTimes(awarenessDestroyCalls);
    expect(destroyDoc).toHaveBeenCalledTimes(1);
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
