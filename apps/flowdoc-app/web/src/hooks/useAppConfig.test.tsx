// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppConfig } from './useAppConfig';
import { getAppConfig } from '../api/client';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, getAppConfig: vi.fn() };
});

const getAppConfigMock = vi.mocked(getAppConfig);

afterEach(() => {
  cleanup();
  getAppConfigMock.mockReset();
});

describe('useAppConfig', () => {
  it('loads the page configuration once', async () => {
    getAppConfigMock.mockResolvedValue({
      collabUrl: 'ws://collab.test',
      bucket: 'demo',
    });
    const { result } = renderHook(() => useAppConfig());
    await waitFor(() =>
      expect(result.current.config).toEqual({
        collabUrl: 'ws://collab.test',
        bucket: 'demo',
      }),
    );
    expect(getAppConfigMock).toHaveBeenCalledTimes(1);
  });

  it('exposes a configuration error', async () => {
    getAppConfigMock.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useAppConfig());
    await waitFor(() => expect(result.current.error?.message).toBe('offline'));
    expect(result.current.config).toBeNull();
  });
});
