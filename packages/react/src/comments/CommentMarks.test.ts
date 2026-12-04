// @vitest-environment jsdom
import {renderHook} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import type {CommentThread} from './types';

const {output} = vi.hoisted(() => ({
  output: {
    isMarkIDShown: {
      value: (_id: string): boolean => true,
    },
  },
}));

vi.mock('@lexical/extension', () => ({
  getExtensionDependencyFromEditor: () => ({output}),
}));

vi.mock('@lexical/react/LexicalComposerContext', () => ({
  useLexicalComposerContext: () => [{}],
}));

import {useSyncCommentMarks} from './CommentMarks';

const author = {id: 'alice', name: 'Alice', color: '#2563eb'};

function thread(
  id: string,
  resolved: boolean,
  anchor: CommentThread['anchor'],
): CommentThread {
  return {
    id,
    documentId: 'doc-1',
    quote: 'quote',
    body: 'body',
    author,
    anchor,
    resolved,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    replies: [],
  };
}

describe('useSyncCommentMarks', () => {
  it('excludes image threads so resolved pins never alter text marks', () => {
    renderHook(() =>
      useSyncCommentMarks(
        [
          thread('text-open', false, {kind: 'text'}),
          thread('text-resolved', true, {kind: 'text'}),
          thread('image-resolved', true, {
            kind: 'image',
            assetId: 'asset-1',
            x: 0.5,
            y: 0.5,
          }),
        ],
        true,
      ),
    );

    const isShown = output.isMarkIDShown.value;
    expect(isShown('text-open')).toBe(true);
    expect(isShown('text-resolved')).toBe(false);
    // An image thread id must not enter the resolved text-mark set.
    expect(isShown('image-resolved')).toBe(true);
  });
});
