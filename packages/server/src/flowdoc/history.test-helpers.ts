// Test-only helpers for building history files.
// Production code must never import this file.

import type {SerializedEditorState} from 'lexical';

import type {FlowdocHistoryFile, FlowdocHistoryVersion} from './types.js';

export type MakeHistoryOptions = {
  /** Adds an `lce-image` node with this asset id to every version document. */
  assetId?: string;
  /** Adds a comment mark with this id to every version document. */
  markId?: string;
  /** Replaces the generated versions entirely. */
  versions?: FlowdocHistoryVersion[];
};

type TestDocumentNode = Record<string, unknown> & {
  type: string;
  children?: TestDocumentNode[];
};

export function makeVersionDocument(options: {
  assetId?: string;
  markId?: string;
}): SerializedEditorState {
  const children: TestDocumentNode[] = [
    {
      type: 'text',
      version: 1,
      detail: 0,
      format: 0,
      mode: 'normal',
      style: '',
      text: 'Hello',
      ...(options.markId === undefined ? {} : {$: {markIds: [options.markId]}}),
    },
  ];
  if (options.assetId !== undefined) {
    children.push({
      type: 'lce-image',
      version: 1,
      assetId: options.assetId,
      alt: 'Example image',
      width: 800,
      height: 600,
    });
  }
  return {
    root: {
      type: 'root',
      version: 1,
      children: [
        {
          type: 'paragraph',
          version: 1,
          children,
          direction: null,
          format: '',
          indent: 0,
          textFormat: 0,
          textStyle: '',
        },
      ],
      direction: null,
      format: '',
      indent: 0,
    },
  } as unknown as SerializedEditorState;
}

export function makeVersion(
  index: number,
  overrides: Partial<FlowdocHistoryVersion> = {},
): FlowdocHistoryVersion {
  return {
    index,
    sourceVersionId: 41 + index,
    actor: {id: 'user_123', name: 'Ada Lovelace'},
    actors: [{id: 'user_123', name: 'Ada Lovelace'}],
    summary: index === 0 ? 'Document created' : 'Updated clause 3',
    createdAt: `2026-12-05T${String(Math.floor(index / 60)).padStart(2, '0')}:${String(
      index % 60,
    ).padStart(2, '0')}:00.000Z`,
    document: makeVersionDocument({}),
    ...overrides,
  };
}

export function makeHistory(options: MakeHistoryOptions = {}): FlowdocHistoryFile {
  if (options.versions !== undefined) {
    return {versions: options.versions};
  }
  const document = makeVersionDocument({
    assetId: options.assetId,
    markId: options.markId,
  });
  return {versions: [makeVersion(0, {document}), makeVersion(1, {document})]};
}
