// Test-only helpers for building comments files.
// Production code must never import this file.

import type {
  FlowdocCommentAuthor,
  FlowdocCommentReply,
  FlowdocCommentThread,
  FlowdocCommentsFile,
} from './types.js';

export const COMMENT_ASSET_ID = '33333333-3333-4333-8333-333333333333';

export function makeAuthor(
  overrides: Partial<FlowdocCommentAuthor> = {},
): FlowdocCommentAuthor {
  return {id: 'user_123', name: 'Ada Lovelace', color: '#2563eb', ...overrides};
}

export function makeReply(
  overrides: Partial<FlowdocCommentReply> = {},
): FlowdocCommentReply {
  return {
    id: 'r-1',
    body: 'Agreed.',
    author: {id: 'user_456', name: 'Grace Hopper'},
    createdAt: '2026-12-05T00:32:00.000Z',
    ...overrides,
  };
}

export function makeThread(
  overrides: Partial<FlowdocCommentThread> = {},
): FlowdocCommentThread {
  return {
    id: 'c-1',
    quote: 'See the image',
    body: 'This clause needs legal review.',
    author: makeAuthor(),
    anchor: {kind: 'text'},
    resolved: false,
    createdAt: '2026-12-05T00:30:00.000Z',
    updatedAt: '2026-12-05T00:31:00.000Z',
    replies: [makeReply()],
    ...overrides,
  };
}

/** A resolved, image-anchored thread as the spec's `comments.json` shows. */
export function makeImageThread(
  overrides: Partial<FlowdocCommentThread> = {},
): FlowdocCommentThread {
  return makeThread({
    id: 'c-2',
    quote: '',
    body: 'Is this the latest revision?',
    anchor: {kind: 'image', assetId: COMMENT_ASSET_ID, x: 0.5, y: 0.25},
    resolved: true,
    createdAt: '2026-12-05T00:40:00.000Z',
    updatedAt: '2026-12-05T00:41:00.000Z',
    replies: [],
    ...overrides,
  });
}

export function makeComments(
  threads: FlowdocCommentThread[] = [makeThread(), makeImageThread()],
): FlowdocCommentsFile {
  return {threads};
}
