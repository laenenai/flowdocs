// Test-only helpers for building pure-export inputs.
// Production code must never import this file.
//
// `makeBuildInput` is synchronous: the fixture PNG is generated once via
// top-level await (the pinned Task 6 tests call `buildFlowdoc(makeBuildInput(...))`
// without awaiting the fixture).

import {createHash} from 'node:crypto';
import type {SerializedEditorState} from 'lexical';
import sharp from 'sharp';

import type {BuildFlowdocInput} from './build.js';
import {makeImageThread, makeThread} from './comments.test-helpers.js';
import {makeHistory} from './history.test-helpers.js';
import {readFlowdocLimits, type FlowdocLimits} from './limits.js';
import {makeSource} from './manifest.test-helpers.js';
import type {
  FlowdocAssetEntry,
  FlowdocCommentsFile,
  FlowdocHistoryFile,
  FlowdocProfile,
  FlowdocSource,
} from './types.js';

export const BUILD_ASSET_ID = '33333333-3333-4333-8333-333333333333';

/** A real 4×4 PNG, generated once so `makeBuildInput` can stay synchronous. */
export const PNG_BYTES: Buffer = await makePngBytes();

export async function makePngBytes(): Promise<Buffer> {
  return sharp({
    create: {
      width: 4,
      height: 4,
      channels: 4,
      background: {r: 18, g: 52, b: 86, alpha: 1},
    },
  })
    .png()
    .toBuffer();
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** An asset entry whose metadata matches the provided bytes exactly. */
export function makeAssetEntry(
  overrides: Partial<FlowdocAssetEntry> = {},
  bytes: Buffer = PNG_BYTES,
): FlowdocAssetEntry {
  return {
    id: BUILD_ASSET_ID,
    path: `assets/${BUILD_ASSET_ID}.png`,
    mimeType: 'image/png',
    byteSize: bytes.length,
    width: 4,
    height: 4,
    sha256: sha256Hex(bytes),
    ...overrides,
  };
}

type TestNode = Record<string, unknown> & {type: string; children?: TestNode[]};

export type MakeBuildDocumentOptions = {
  /** Adds an `lce-image` node referencing this asset id. */
  assetId?: string;
  /** Comment marks on the text node; defaults to `['c-1']`. */
  markIds?: string[];
};

/** root > paragraph > [marked text (+ optional image)]. */
export function makeBuildDocument(
  options: MakeBuildDocumentOptions = {},
): SerializedEditorState {
  const children: TestNode[] = [
    {
      type: 'text',
      version: 1,
      detail: 0,
      format: 0,
      mode: 'normal',
      style: '',
      text: 'Hello',
      $: {markIds: options.markIds ?? ['c-1']},
    },
  ];
  if (options.assetId !== undefined) {
    children.push({
      type: 'lce-image',
      version: 1,
      assetId: options.assetId,
      alt: 'Example image',
      width: 4,
      height: 4,
    });
  }
  return {
    root: {
      type: 'root',
      version: 1,
      direction: null,
      format: '',
      indent: 0,
      children: [
        {
          type: 'paragraph',
          version: 1,
          direction: null,
          format: '',
          indent: 0,
          textFormat: 0,
          textStyle: '',
          children,
        },
      ],
    },
  } as unknown as SerializedEditorState;
}

/** One text-anchored thread (`c-1`, matching the document mark), plus an
 * image-anchored thread (`c-2`) when requested. */
export function makeBuildComments(withImageAnchor = false): FlowdocCommentsFile {
  return {
    threads: withImageAnchor ? [makeThread(), makeImageThread()] : [makeThread()],
  };
}

export type MakeBuildInputOptions = {
  profile?: FlowdocProfile;
  includeHistory?: boolean;
  /** An explicit asset list, or a count of generated PNG assets (0–4). */
  assets?: Array<{entry: FlowdocAssetEntry; bytes: Buffer}> | number;
  commentsWithImageAnchor?: boolean;
  comments?: FlowdocCommentsFile | null;
  history?: FlowdocHistoryFile | null;
  document?: SerializedEditorState;
  /** Comment marks on the default document; ignored with a document override. */
  markIds?: string[];
  warnings?: string[];
  source?: FlowdocSource;
  lexicalVersion?: string;
  limits?: FlowdocLimits;
};

const GENERATED_ASSET_IDS = [
  '33333333-3333-4333-8333-333333333333',
  '23333333-3333-4333-8333-333333333333',
  '13333333-3333-4333-8333-333333333333',
  '03333333-3333-4333-8333-333333333333',
];

function makeAssets(
  requested: Array<{entry: FlowdocAssetEntry; bytes: Buffer}> | number | undefined,
): Array<{entry: FlowdocAssetEntry; bytes: Buffer}> {
  if (requested === undefined) {
    return [{entry: makeAssetEntry(), bytes: PNG_BYTES}];
  }
  if (typeof requested !== 'number') {
    return requested;
  }
  if (!Number.isInteger(requested) || requested < 0 || requested > GENERATED_ASSET_IDS.length) {
    throw new Error(
      `makeBuildInput: asset count must be an integer between 0 and ${GENERATED_ASSET_IDS.length}`,
    );
  }
  // Deliberately descending (unsorted) so tests can observe the builder sorting.
  return GENERATED_ASSET_IDS.slice(0, requested).map((id) => ({
    entry: makeAssetEntry({id, path: `assets/${id}.png`}),
    bytes: PNG_BYTES,
  }));
}

export function makeBuildInput(
  options: MakeBuildInputOptions = {},
): BuildFlowdocInput {
  const profile = options.profile ?? 'archive';
  return {
    profile,
    source: options.source ?? makeSource(),
    lexicalVersion: options.lexicalVersion ?? '0.54.0',
    document:
      options.document ??
      makeBuildDocument({
        assetId: profile === 'content' ? BUILD_ASSET_ID : undefined,
        markIds: options.markIds,
      }),
    comments:
      options.comments !== undefined
        ? options.comments
        : makeBuildComments(options.commentsWithImageAnchor === true),
    history:
      options.history !== undefined
        ? options.history
        : options.includeHistory === true
          ? makeHistory()
          : null,
    assets: makeAssets(options.assets),
    warnings: options.warnings ?? [],
    limits: options.limits ?? readFlowdocLimits({} as NodeJS.ProcessEnv),
  };
}
