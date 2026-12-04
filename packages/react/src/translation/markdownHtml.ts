import {buildEditorFromExtensions} from '@lexical/extension';
import {$generateHtmlFromNodes} from '@lexical/html';
import {LinkExtension} from '@lexical/link';
import {ListExtension} from '@lexical/list';
import {
  $convertFromMarkdownString,
  MdastCommonMarkExtension,
  MdastExtension,
  MdastGfmExtension,
} from '@lexical/mdast';
import {RichTextExtension} from '@lexical/rich-text';
import {TableExtension} from '@lexical/table';
import {defineExtension} from 'lexical';
import {editorTheme} from '../extensions';
import type {TranslationSegment} from './types';

/**
 * A headless editor used only to turn stored Markdown segments into HTML for
 * the read-only pane. It mirrors the nodes the main editor and server can
 * read so headings, lists, tables, links, and inline formatting survive.
 */
const translationExtension = defineExtension({
  dependencies: [
    RichTextExtension,
    ListExtension,
    LinkExtension,
    TableExtension,
    MdastCommonMarkExtension,
    MdastGfmExtension,
    MdastExtension,
  ],
  name: '@lexical-collab/react/translation-pane',
  namespace: '@lexical-collab/react/translation-pane',
  theme: editorTheme,
});

export type RenderedSegment = {
  blockId: string;
  html: string;
};

/**
 * Converts a single Markdown string to HTML using the same theme classes as
 * the main editor. Requires a DOM (the pane renders in the browser).
 */
export function markdownToHtml(markdown: string): string {
  return segmentsToHtml([{blockId: '', markdown}])[0]?.html ?? '';
}

/**
 * Converts every stored segment in one pass, preserving block order and ids.
 */
export function segmentsToHtml(
  segments: readonly TranslationSegment[],
): RenderedSegment[] {
  if (segments.length === 0) {
    return [];
  }

  const editor = buildEditorFromExtensions(translationExtension);
  try {
    return segments.map((segment) => {
      editor.update(
        () => {
          $convertFromMarkdownString(segment.markdown);
        },
        {discrete: true},
      );
      const html = editor.read('latest', () => $generateHtmlFromNodes(editor));
      return {blockId: segment.blockId, html};
    });
  } finally {
    editor.dispose();
  }
}

const RTL_LANGUAGE_CODES = new Set([
  'ar',
  'arc',
  'ckb',
  'dv',
  'fa',
  'he',
  'iw',
  'ku',
  'ps',
  'sd',
  'ug',
  'ur',
  'yi',
]);

/**
 * True for right-to-left languages. Arabic and its regional variants
 * (`ar`, `ar-EG`, …) are the primary case; other common RTL codes are
 * included so the pane does not need a second option.
 */
export function isRtlLanguage(language: string): boolean {
  const [base, ...subtags] = language.toLowerCase().split('-');
  if (base !== undefined && RTL_LANGUAGE_CODES.has(base)) {
    return true;
  }
  return subtags.some(
    (subtag) =>
      subtag === 'arab' || subtag === 'hebr' || subtag === 'thaa',
  );
}
