// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SectionPreview } from './SectionPreview';
import { ApiError } from '../api/client';
import { loadSectionPreview } from '../api/preview';

vi.mock('../api/preview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/preview')>();
  return { ...actual, loadSectionPreview: vi.fn() };
});

const loadMock = vi.mocked(loadSectionPreview);

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly elements: Element[] = [];
  private readonly callback: IntersectionObserverCallback;

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.elements.push(element);
  }

  unobserve(): void {}

  disconnect(): void {}

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  emit(intersecting: boolean): void {
    this.callback(
      this.elements.map(
        (target) =>
          ({ target, isIntersecting: intersecting }) as IntersectionObserverEntry,
      ),
      this as unknown as IntersectionObserver,
    );
  }
}

describe('SectionPreview', () => {
  beforeEach(() => {
    loadMock.mockReset();
    FakeIntersectionObserver.instances = [];
  });

  afterEach(cleanup);

  it('renders loaded markdown as HTML', async () => {
    loadMock.mockResolvedValue('## Overview\n\nA **bold** paragraph.');
    render(
      <SectionPreview
        contentDocumentId="content-1"
      />,
    );

    expect(screen.getByText('Loading section…')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeTruthy();
    expect(screen.getByText('bold')).toBeTruthy();
  });

  it('shows an actionable error and can retry', async () => {
    loadMock.mockRejectedValueOnce(new Error('nope')).mockResolvedValueOnce('Recovered');
    render(
      <SectionPreview
        contentDocumentId="content-1"
      />,
    );

    expect(await screen.findByText(/Could not load this section preview/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Recovered')).toBeTruthy();
  });

  it('renders an empty state for empty markdown', async () => {
    loadMock.mockResolvedValue('');
    render(
      <SectionPreview
        contentDocumentId="content-1"
      />,
    );
    expect(await screen.findByText('This section is empty.')).toBeTruthy();
  });

  it('refetches when another user bumps the content revision', async () => {
    loadMock.mockResolvedValueOnce('Before').mockResolvedValueOnce('After edit');
    const { rerender } = render(
      <SectionPreview
        contentDocumentId="content-1"
        revision={0}
      />,
    );
    expect(await screen.findByText('Before')).toBeTruthy();

    rerender(
      <SectionPreview
        contentDocumentId="content-1"
        revision={1}
      />,
    );
    expect(await screen.findByText('After edit')).toBeTruthy();
    expect(loadMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the last content visible while a revision refresh is in flight', async () => {
    let resolveRefresh!: (markdown: string) => void;
    loadMock
      .mockResolvedValueOnce('Before')
      .mockImplementationOnce(
        () => new Promise<string>((resolve) => {
          resolveRefresh = resolve;
        }),
      );
    const { rerender } = render(
      <SectionPreview
        contentDocumentId="content-1"
        revision={0}
      />,
    );
    expect(await screen.findByText('Before')).toBeTruthy();

    rerender(
      <SectionPreview
        contentDocumentId="content-1"
        revision={1}
      />,
    );

    expect(screen.getByText('Before')).toBeTruthy();
    expect(screen.queryByText('Loading section…')).toBeNull();

    await act(async () => {
      resolveRefresh('After edit');
    });
    expect(await screen.findByText('After edit')).toBeTruthy();
  });

  it('does not fetch until the section is near the viewport', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    try {
      loadMock.mockResolvedValue('Lazy body');
      render(
        <SectionPreview
          contentDocumentId="content-1"
        />,
      );

      expect(loadMock).not.toHaveBeenCalled();
      expect(screen.getByText('Loading section…')).toBeTruthy();

      await act(async () => {
        FakeIntersectionObserver.instances[0]!.emit(true);
      });
      expect(await screen.findByText('Lazy body')).toBeTruthy();
      expect(loadMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refetches when the section re-enters the viewport', async () => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
    try {
      loadMock.mockResolvedValueOnce('First').mockResolvedValueOnce('Second');
      render(<SectionPreview contentDocumentId="content-1" />);
      const observer = FakeIntersectionObserver.instances[0]!;

      await act(async () => observer.emit(true));
      expect(await screen.findByText('First')).toBeTruthy();

      await act(async () => observer.emit(false));
      await act(async () => observer.emit(true));
      expect(await screen.findByText('Second')).toBeTruthy();
      expect(loadMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows a friendly message for a rate-limited preview', async () => {
    loadMock.mockRejectedValue(new ApiError(429, { error: 'TooManyRequests' }));
    render(
      <SectionPreview
        contentDocumentId="content-1"
      />,
    );
    expect(
      await screen.findByText('This section is busy. Try again in a moment.'),
    ).toBeTruthy();
  });
});
