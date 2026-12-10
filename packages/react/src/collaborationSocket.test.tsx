// @vitest-environment jsdom
import {act, renderHook} from '@testing-library/react';
import {StrictMode} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {useCollaborationSocket} from './collaborationSocket';

const providerMock = vi.hoisted(() => {
  type WebsocketOptions = {
    autoConnect?: boolean;
    url?: string;
  };
  type WebsocketInstance = {
    connect: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    options: WebsocketOptions;
  };

  const instances: WebsocketInstance[] = [];

  class MockHocuspocusProviderWebsocket {
    readonly options: WebsocketOptions;
    readonly connect = vi.fn();
    readonly destroy = vi.fn();

    constructor(options: WebsocketOptions) {
      this.options = options;
      instances.push(this);
    }
  }

  return {instances, MockHocuspocusProviderWebsocket};
});

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProviderWebsocket: providerMock.MockHocuspocusProviderWebsocket,
}));

describe('useCollaborationSocket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    providerMock.instances.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates one websocket with the url and autoConnect disabled', () => {
    const {result} = renderHook(() => useCollaborationSocket('ws://test'));

    expect(providerMock.instances).toHaveLength(1);
    expect(providerMock.instances[0]?.options).toEqual({
      autoConnect: false,
      url: 'ws://test',
    });
    expect(result.current).toBe(providerMock.instances[0]);
  });

  it('connects the socket only after timers advance', async () => {
    const {result} = renderHook(() => useCollaborationSocket('ws://test'));
    const socket = result.current;

    expect(socket).not.toBeNull();
    expect(socket?.connect).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(socket?.connect).toHaveBeenCalledTimes(1);
  });

  it('destroys the socket on unmount and never connects it', async () => {
    const {result, unmount} = renderHook(() =>
      useCollaborationSocket('ws://test'),
    );
    const socket = result.current;

    unmount();

    expect(socket?.destroy).toHaveBeenCalledTimes(1);
    expect(socket?.connect).not.toHaveBeenCalled();

    // The pending connect timer is cleared, so a later tick cannot fire it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(socket?.connect).not.toHaveBeenCalled();
  });

  it('does not create or connect a socket for an empty url', async () => {
    const {result} = renderHook(() => useCollaborationSocket(''));

    expect(result.current).toBeNull();
    expect(providerMock.instances).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(providerMock.instances).toHaveLength(0);
  });

  it('ends up with exactly one live, connecting socket under StrictMode', async () => {
    const {result} = renderHook(() => useCollaborationSocket('ws://test'), {
      wrapper: StrictMode,
    });

    expect(result.current).not.toBeNull();
    const live = result.current as unknown as (typeof providerMock.instances)[number];
    expect(live).toBe(providerMock.instances.at(-1));
    // In development StrictMode the first effect pass is discarded; whether
    // or not that double-invoke runs here, no discarded socket may connect.
    for (const instance of providerMock.instances) {
      if (instance !== live) {
        expect(instance.destroy).toHaveBeenCalledTimes(1);
        expect(instance.connect).not.toHaveBeenCalled();
      }
    }

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(live.connect).toHaveBeenCalledTimes(1);
    expect(
      providerMock.instances.filter(
        (instance) => instance.connect.mock.calls.length > 0,
      ),
    ).toHaveLength(1);
  });
});
