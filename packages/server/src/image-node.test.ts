import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
} from '@lexical/mdast';
import {describe, expect, it} from 'vitest';

import {createHeadlessEditor} from './editor.js';
import {
  $createImageNode,
  ImageNode,
  IMAGE_NODE_TYPE,
  IMAGE_NODE_VERSION,
} from './image-node.js';
import {
  createYStateFromMarkdown,
  markdownFromYState,
} from './markdown.js';

const ASSET_ID = '11111111-1111-4111-8111-111111111111';
const EXTERNAL_URL = 'https://example.test/cat.png';

function importMarkdown(markdown: string) {
  const editor = createHeadlessEditor();
  editor.update(
    () => {
      $convertFromMarkdownString(markdown);
    },
    {discrete: true},
  );
  return editor;
}

describe('server image node and Markdown integration', () => {
  it('imports ![alt](asset:<id>) as an lce-image node and exports it unchanged', () => {
    const editor = importMarkdown(`Before\n\n![A cat](asset:${ASSET_ID})\n\nAfter`);
    const json = JSON.stringify(editor.getEditorState().toJSON());

    expect(json).toContain(`"type":"${IMAGE_NODE_TYPE}"`);
    expect(json).toContain(`"version":${IMAGE_NODE_VERSION}`);
    expect(json).toContain(ASSET_ID);

    const markdown = editor.read(() => $convertToMarkdownString());
    expect(markdown).toContain(`![A cat](asset:${ASSET_ID})`);
  });

  it('round-trips an image through the shared Yjs state', () => {
    const yState = createYStateFromMarkdown(
      `![A cat](asset:${ASSET_ID})`,
    );
    const markdown = markdownFromYState(yState);
    expect(markdown).toContain(`![A cat](asset:${ASSET_ID})`);
  });

  it('round-trips an image through Markdown re-import', () => {
    const editor = importMarkdown(`![A cat](asset:${ASSET_ID})`);
    const state = editor.read(() => $convertToMarkdownString());
    const reimported = importMarkdown(state);
    const json = JSON.stringify(reimported.getEditorState().toJSON());
    expect(json).toContain(ASSET_ID);
  });

  it('ignores external image URLs without throwing', () => {
    expect(() =>
      importMarkdown(`![cat](${EXTERNAL_URL})`),
    ).not.toThrow();
    const editor = importMarkdown(`![cat](${EXTERNAL_URL})`);
    const json = JSON.stringify(editor.getEditorState().toJSON());
    expect(json).not.toContain(IMAGE_NODE_TYPE);
    const markdown = editor.read(() => $convertToMarkdownString());
    expect(markdown).not.toContain(EXTERNAL_URL);
  });

  it('serializes and deserializes the documented JSON shape', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const node = $createImageNode(ASSET_ID, 'Alt text', 640, 480);
        const json = node.exportJSON();
        expect(json).toMatchObject({
          type: 'lce-image',
          version: 1,
          assetId: ASSET_ID,
          alt: 'Alt text',
          width: 640,
          height: 480,
        });
        const restored = ImageNode.importJSON(json);
        expect(restored.getAssetId()).toBe(ASSET_ID);
        expect(restored.getAlt()).toBe('Alt text');
        expect(restored.getWidth()).toBe(640);
        expect(restored.getHeight()).toBe(480);
        expect(ImageNode.clone(restored)).not.toBe(restored);
      },
      {discrete: true},
    );
  });
});
