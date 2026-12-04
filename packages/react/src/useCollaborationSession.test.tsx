// @vitest-environment jsdom
import {renderHook} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {
  resolveProviderToken,
} from './CollaborativeEditor';
import {useCollaborationSession} from './useCollaborationSession';

const providerMock = vi.hoisted(() => {
  type ProviderOptions = {
    token?: string;
  };
  type ProviderInstance = {
    destroy: ReturnType<typeof vi.fn>;
    options: ProviderOptions;
  };

  const instances: ProviderInstance[] = [];

  class MockHocuspocusProvider {
    readonly options: ProviderOptions;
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
