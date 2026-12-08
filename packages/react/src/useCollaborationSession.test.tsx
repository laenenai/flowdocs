// @vitest-environment jsdom
import {renderHook} from '@testing-library/react';
import {StrictMode} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Awareness} from 'y-protocols/awareness';
import * as Y from 'yjs';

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
  type Listener = () => void;
  type ProviderInstance = {
    attach: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    options: ProviderOptions;
    listenerCount: number;
    effectiveName: string;
  };

  const instances: ProviderInstance[] = [];
  const failures: {attach: Error | null; construct: Error | null} = {attach: null, construct: null};

  class MockHocuspocusProvider {
    readonly options: ProviderOptions;
    private readonly listeners = new Set<Listener>();
    readonly attach = vi.fn(() => {
      this.listeners.add(() => {});
      if (failures.attach !== null) throw failures.attach;
    });
    readonly connect = vi.fn();
    readonly destroy = vi.fn(() => {
      this.listeners.clear();
      const socket = this.options.websocketProvider as
        | {detach?: (provider: MockHocuspocusProvider) => void}
        | undefined;
      socket?.detach?.(this);
    });

    constructor(options: ProviderOptions) {
      if (failures.construct !== null) throw failures.construct;
      this.options = options;
      instances.push(this);
    }

    get listenerCount(): number { return this.listeners.size; }
    get effectiveName(): string { return this.options.name ?? ''; }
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

describe('useCollaborationSession construction, attachment and StrictMode lifecycle', () => {
  beforeEach(() => { providerMock.instances.length = 0; });
  afterEach(() => { vi.restoreAllMocks(); });

  it('creates and cleans up only its own providers through StrictMode replay', () => {
    const socket = {connect: vi.fn()} as unknown as CollaborationSocket;
    const {unmount} = renderHook(
      () => useCollaborationSession('doc-1', 'ws://collab.test', 'jwt-token-1', undefined, socket),
      {wrapper: StrictMode},
    );

    expect(providerMock.instances).toHaveLength(2);
    const [discarded, live] = providerMock.instances;
    expect(discarded?.destroy).toHaveBeenCalledTimes(1);
    expect(discarded?.listenerCount).toBe(0);
    expect(live?.destroy).not.toHaveBeenCalled();
    expect(live?.listenerCount).toBe(1);
    expect(socket.connect).not.toHaveBeenCalled();

    unmount();
    expect(live?.destroy).toHaveBeenCalledTimes(1);
    expect(live?.listenerCount).toBe(0);
    expect(discarded?.destroy).toHaveBeenCalledTimes(1);
  });

  it('destroys the document and awareness when provider construction fails without a later cleanup replay', () => {
    const destroyAwareness = vi.spyOn(Awareness.prototype, 'destroy');
    const destroyDoc = vi.spyOn(Y.Doc.prototype, 'destroy');
    providerMock.failures.construct = new Error('constructor failed');

    const {result, unmount} = renderHook(() => useCollaborationSession('doc-1', 'ws://collab.test'));
    expect(result.current.session).toBeNull();
    expect(result.current.error?.message).toBe('constructor failed');
    expect(providerMock.instances).toHaveLength(0);
    expect(destroyAwareness).toHaveBeenCalled();
    expect(destroyDoc).toHaveBeenCalledTimes(1);
    const awarenessCalls = destroyAwareness.mock.calls.length;

    unmount();
    expect(destroyAwareness).toHaveBeenCalledTimes(awarenessCalls);
    expect(destroyDoc).toHaveBeenCalledTimes(1);
  });

  it('destroys a failed attachment and its listeners without detaching an incumbent provider with the same name', () => {
    const destroyAwareness = vi.spyOn(Awareness.prototype, 'destroy');
    const destroyDoc = vi.spyOn(Y.Doc.prototype, 'destroy');
    const preExisting = {name: 'doc-1'};
    const providerMap = new Map<string, unknown>([['doc-1', preExisting]]);
    const configuration = {providerMap};
    const socket = {
      configuration,
      connect: vi.fn(),
      destroy: vi.fn(),
      detach: vi.fn(() => { configuration.providerMap.delete('doc-1'); }),
    } as unknown as CollaborationSocket;
    providerMock.failures.attach = new Error('attachment failed');

    const {result, unmount} = renderHook(() =>
      useCollaborationSession('doc-1', 'ws://collab.test', undefined, undefined, socket),
    );
    expect(result.current.session).toBeNull();
    expect(result.current.error?.message).toBe('attachment failed');
    expect(providerMock.instances).toHaveLength(1);
    const provider = providerMock.instances[0]!;
    expect(provider.destroy).toHaveBeenCalledTimes(1);
    expect(provider.listenerCount).toBe(0);
    expect(socket.detach).toHaveBeenCalledWith(provider);
    expect(providerMap.get('doc-1')).toBe(preExisting);
    expect(destroyAwareness).toHaveBeenCalled();
    expect(destroyDoc).toHaveBeenCalledTimes(1);
    expect(socket.destroy).not.toHaveBeenCalled();
    const awarenessCalls = destroyAwareness.mock.calls.length;

    unmount();
    expect(provider.destroy).toHaveBeenCalledTimes(1);
    expect(destroyAwareness).toHaveBeenCalledTimes(awarenessCalls);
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
