// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { listCommands, type AppCommand } from '../api/app';
import { useHostCommands } from './useHostCommands';

vi.mock('../api/app', () => ({
  listCommands: vi.fn(),
}));

const listCommandsMock = vi.mocked(listCommands);

const command: AppCommand = {
  id: 'insert-date',
  label: 'Insert date',
  hint: 'Today',
  keywords: ['date', 'today'],
  text: '2026-12-09',
};

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  listCommandsMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useHostCommands', () => {
  it('fetches once and maps command text into insertText', async () => {
    listCommandsMock.mockResolvedValueOnce([command]);
    const { result, rerender } = renderHook(() => useHostCommands());
    await flush();

    expect(listCommandsMock).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
    expect(result.current.config?.items).toHaveLength(1);
    expect(result.current.config?.items[0]).toMatchObject({
      id: command.id,
      label: command.label,
      hint: command.hint,
      keywords: command.keywords,
    });

    const insertText = vi.fn();
    result.current.config?.items[0].run({ insertText });
    expect(insertText).toHaveBeenCalledWith('2026-12-09');

    const initialConfig = result.current.config;
    rerender();
    await flush();
    expect(listCommandsMock).toHaveBeenCalledTimes(1);
    expect(result.current.config).toBe(initialConfig);
  });

  it('returns no config and a non-blocking error when loading fails', async () => {
    listCommandsMock.mockRejectedValueOnce(
      new ApiError(500, { error: 'commands unavailable' }),
    );

    const { result } = renderHook(() => useHostCommands());
    await flush();

    expect(result.current.config).toBeUndefined();
    expect(result.current.error).toBe('commands unavailable');
  });
});
