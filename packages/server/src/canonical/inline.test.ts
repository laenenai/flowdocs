import {$createAutoLinkNode, $createLinkNode} from '@lexical/link';
import {
  $createLineBreakNode,
  $createTabNode,
  $createTextNode,
  IS_BOLD,
  IS_CODE,
  IS_HIGHLIGHT,
  IS_ITALIC,
  IS_STRIKETHROUGH,
  IS_SUBSCRIPT,
  IS_SUPERSCRIPT,
  IS_UNDERLINE,
} from 'lexical';
import {describe, expect, it} from 'vitest';

import {createHeadlessEditor} from '../editor.js';
import {$createHostAnchorNode} from '../host-anchor-node.js';
import {$createImageNode} from '../image-node.js';
import {$createMentionNode} from '../mention-node.js';
import {
  CanonicalMissingAssetHashError,
  CanonicalUnsupportedMarkError,
  CanonicalUnsupportedNodeError,
} from './errors.js';
import {$inlineFromCanonical, $inlineToCanonical} from './inline.js';

const ctx = {
  assets: (assetId: string) =>
    assetId === 'asset-1' ? 'a'.repeat(64) : undefined,
  requireAssetHashes: true,
};

describe('$inlineToCanonical', () => {
  it('keeps every built-in mark in Lexical bit order', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const text = $createTextNode('Wow').setFormat(
          IS_BOLD |
            IS_ITALIC |
            IS_UNDERLINE |
            IS_STRIKETHROUGH |
            IS_CODE |
            IS_SUBSCRIPT |
            IS_SUPERSCRIPT |
            IS_HIGHLIGHT,
        );
        expect($inlineToCanonical(text, ctx)).toEqual([
          {
            type: 'text',
            text: 'Wow',
            marks: [
              'bold',
              'italic',
              'underline',
              'strikethrough',
              'code',
              'subscript',
              'superscript',
              'highlight',
            ],
          },
        ]);
      },
      {discrete: true},
    );
  });

  it('omits marks when the text has no formatting', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect($inlineToCanonical($createTextNode('plain'), ctx)).toEqual([
          {type: 'text', text: 'plain'},
        ]);
      },
      {discrete: true},
    );
  });

  it('converts line breaks and tabs', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect($inlineToCanonical($createLineBreakNode(), ctx)).toEqual([
          {type: 'linebreak'},
        ]);
        expect($inlineToCanonical($createTabNode(), ctx)).toEqual([
          {type: 'tab'},
        ]);
      },
      {discrete: true},
    );
  });

  it('emits a present image with its hash', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const image = $createImageNode('asset-1', 'diagram', 640, 480);
        expect($inlineToCanonical(image, ctx)).toEqual([
          {
            type: 'image',
            assetId: 'asset-1',
            alt: 'diagram',
            width: 640,
            height: 480,
            sha256: 'a'.repeat(64),
            assetStatus: 'present',
          },
        ]);
      },
      {discrete: true},
    );
  });

  it('fails loudly when a live image has no hash', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect(() =>
          $inlineToCanonical($createImageNode('missing-asset'), ctx),
        ).toThrow(CanonicalMissingAssetHashError);
      },
      {discrete: true},
    );
  });

  it('emits an explicit missing asset for a historical read', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect(
          $inlineToCanonical($createImageNode('missing-asset'), {
            ...ctx,
            requireAssetHashes: false,
          }),
        ).toEqual([
          expect.objectContaining({
            type: 'image',
            assetId: 'missing-asset',
            sha256: null,
            assetStatus: 'missing',
          }),
        ]);
      },
      {discrete: true},
    );
  });
});

describe('$inlineFromCanonical', () => {
  it('rejects an unknown mark', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect(() =>
          $inlineFromCanonical(
            {type: 'text', text: 'x', marks: ['sparkle']},
            ctx,
          ),
        ).toThrow(CanonicalUnsupportedMarkError);
      },
      {discrete: true},
    );
  });

  it('rejects a typed mark with attributes', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect(() =>
          $inlineFromCanonical(
            {
              type: 'text',
              text: 'x',
              marks: [{type: 'bold', attrs: {weight: 700}}],
            },
            ctx,
          ),
        ).toThrow(CanonicalUnsupportedMarkError);
      },
      {discrete: true},
    );
  });

  it('hydrates built-in string marks', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const node = $inlineFromCanonical(
          {type: 'text', text: 'bold', marks: ['bold', 'highlight']},
          ctx,
        );
        expect($inlineToCanonical(node, ctx)).toEqual([
          {type: 'text', text: 'bold', marks: ['bold', 'highlight']},
        ]);
      },
      {discrete: true},
    );
  });

  it('rejects an unknown inline node instead of dropping it', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect(() =>
          $inlineFromCanonical(
            {type: 'unknown', nodeType: 'future-inline', meta: {}},
            ctx,
          ),
        ).toThrow(CanonicalUnsupportedNodeError);
      },
      {discrete: true},
    );
  });
});

describe('inline link, mention, and anchor round-trips', () => {
  it('keeps a link title and href in both directions', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const link = $createLinkNode('https://example.test', {
          title: 'Example',
        });
        link.append($createTextNode('site'));

        const canonical = $inlineToCanonical(link, ctx);
        expect(canonical).toEqual([
          {
            type: 'link',
            href: 'https://example.test',
            title: 'Example',
            content: [{type: 'text', text: 'site'}],
          },
        ]);

        const restored = $inlineFromCanonical(canonical[0]!, ctx);
        expect($inlineToCanonical(restored, ctx)).toEqual(canonical);
      },
      {discrete: true},
    );
  });

  it('marks an autolink as automatic', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const link = $createAutoLinkNode('https://example.test');
        link.append($createTextNode('example'));

        expect($inlineToCanonical(link, ctx)).toEqual([
          {
            type: 'link',
            href: 'https://example.test',
            title: null,
            autoLink: true,
            content: [{type: 'text', text: 'example'}],
          },
        ]);

        const restored = $inlineFromCanonical(
          {
            type: 'link',
            href: 'https://example.test',
            title: null,
            autoLink: true,
            content: [{type: 'text', text: 'example'}],
          },
          ctx,
        );
        expect($inlineToCanonical(restored, ctx)).toEqual([
          {
            type: 'link',
            href: 'https://example.test',
            title: null,
            autoLink: true,
            content: [{type: 'text', text: 'example'}],
          },
        ]);
      },
      {discrete: true},
    );
  });

  it('round-trips a mention', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const mention = $createMentionNode({id: 'user-1', label: 'Ada'});
        const canonical = $inlineToCanonical(mention, ctx);
        expect(canonical).toEqual([
          {type: 'mention', id: 'user-1', label: 'Ada'},
        ]);

        const restored = $inlineFromCanonical(canonical[0]!, ctx);
        expect($inlineToCanonical(restored, ctx)).toEqual(canonical);
      },
      {discrete: true},
    );
  });

  it('round-trips an inline anchor', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const anchor = $createHostAnchorNode({
          anchorType: 'document',
          ref: 'ref-1',
          label: 'Doc',
          display: 'inline',
        });
        const canonical = $inlineToCanonical(anchor, ctx);
        expect(canonical).toEqual([
          {
            type: 'anchor',
            anchorType: 'document',
            ref: 'ref-1',
            label: 'Doc',
            display: 'inline',
          },
        ]);

        const restored = $inlineFromCanonical(canonical[0]!, ctx);
        expect($inlineToCanonical(restored, ctx)).toEqual(canonical);
      },
      {discrete: true},
    );
  });
});
