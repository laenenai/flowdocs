import {describe, expect, it} from 'vitest';
import {pdfThreadsForAsset, type PdfCommentThread} from 'flowdoc-pdf/core';
import type {CommentThread} from '../comments/types';

const pdfThread: PdfCommentThread = {
  id: 'thread-1',
  documentId: 'doc-1',
  quote: 'quote',
  body: 'body',
  author: {id: 'user-1', name: 'User'},
  anchor: {
    kind: 'pdf',
    assetId: 'asset-1',
    annotationId: 'annotation-1',
    page: 0,
  },
  resolved: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  replies: [],
};

describe('FlowDoc and flowdoc-pdf comment contracts', () => {
  it('keeps viewer threads assignable to FlowDoc comment threads', () => {
    const flowdocThread: CommentThread = pdfThread;
    expect(flowdocThread.anchor.kind).toBe('pdf');
  });

  it('filters mixed FlowDoc threads without a mapping copy', () => {
    const mixed: CommentThread[] = [
      pdfThread,
      {...pdfThread, id: 'text-thread', anchor: {kind: 'text'}},
      {
        ...pdfThread,
        id: 'image-thread',
        anchor: {kind: 'image', assetId: 'asset-1', x: 0.5, y: 0.5},
      },
    ];

    expect(pdfThreadsForAsset(mixed, 'asset-1').map((thread) => thread.id)).toEqual([
      'thread-1',
    ]);
    expect(mixed).toHaveLength(3);
  });
});
