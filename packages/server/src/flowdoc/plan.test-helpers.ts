// Test-only helpers for building parsed FlowDoc archives.
// Production code must never import this file.

import type {SerializedEditorState} from 'lexical';

import {makeComments} from './comments.test-helpers.js';
import {makeHistory} from './history.test-helpers.js';
import {makeAsset, makeManifest} from './manifest.test-helpers.js';
import type {FlowdocProfile, ParsedFlowdoc} from './types.js';

export const PLAN_ASSET_ID = '33333333-3333-4333-8333-333333333333';

export type MakeParsedFlowdocOptions = {
  profile?: FlowdocProfile;
  orphanMark?: string;
  orphanThread?: boolean;
  warnings?: string[];
};

function makeDocument(options: MakeParsedFlowdocOptions): SerializedEditorState {
  const markIds = [
    'c-1',
    ...(options.orphanThread === true ? [] : ['c-2']),
    ...(options.orphanMark === undefined ? [] : [options.orphanMark]),
  ];
  return {
    root: {
      type: 'root',
      version: 1,
      children: [
        {
          type: 'paragraph',
          version: 1,
          $: {blockId: 'b1'},
          children: [
            {
              type: 'text',
              version: 1,
              $: {markIds},
              detail: 0,
              format: 0,
              mode: 'normal',
              style: '',
              text: 'Review this clause',
            },
            {
              type: 'lce-image',
              version: 1,
              assetId: PLAN_ASSET_ID,
              alt: 'Example image',
              width: 800,
              height: 600,
            },
          ],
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

export function makeParsedFlowdoc(
  options: MakeParsedFlowdocOptions = {},
): ParsedFlowdoc {
  const entry = makeAsset({id: PLAN_ASSET_ID});
  const bytes = Buffer.from('source image');
  return {
    manifest: makeManifest({profile: options.profile ?? 'archive'}),
    document: makeDocument(options),
    assets: new Map([
      [
        PLAN_ASSET_ID,
        {
          entry,
          bytes,
          processed: {
            data: Buffer.from('processed image'),
            mimeType: 'image/png',
            width: 800,
            height: 600,
            sha256: entry.sha256,
          },
        },
      ],
    ]),
    // Content imports deliberately discard these if an internally built parsed
    // value carries them, rather than regenerating their comment/history ids.
    comments: makeComments(),
    annotations: null,
    history: makeHistory({assetId: PLAN_ASSET_ID, markId: 'c-1'}),
    warnings: [...(options.warnings ?? [])],
  };
}
