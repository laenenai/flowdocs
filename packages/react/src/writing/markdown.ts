import {
  CHECK_LIST,
  HEADING,
  ORDERED_LIST,
  QUOTE,
  UNORDERED_LIST,
  type Transformer,
} from '@lexical/markdown';

/**
 * The markdown shortcuts a writer can type. Code fences are deliberately
 * absent until FlowDoc ships code blocks; the rest map to nodes the document
 * format already supports.
 */
export const MARKDOWN_TRANSFORMERS: Transformer[] = [
  HEADING,
  QUOTE,
  UNORDERED_LIST,
  ORDERED_LIST,
  CHECK_LIST,
];
