import {BlockIdExtension, buildEditorFromExtensions} from '@lexical/extension';
import {AutoLinkNode, LinkExtension} from '@lexical/link';
import {ListExtension} from '@lexical/list';
import {MarkStateExtension} from '@lexical/mark';
import {
  MdastCommonMarkExtension,
  MdastExtension,
  MdastGfmExtension,
} from '@lexical/mdast';
import {RichTextExtension} from '@lexical/rich-text';
import {TableExtension} from '@lexical/table';
import {
  createBindingV2__EXPERIMENTAL,
  syncLexicalUpdateToYjsV2__EXPERIMENTAL,
  syncYjsChangesToLexicalV2__EXPERIMENTAL,
  syncYjsStateToLexicalV2__EXPERIMENTAL,
  type BindingV2,
  type Provider,
} from '@lexical/yjs';
import {
  configExtension,
  defineExtension,
  SKIP_COLLAB_TAG,
  type LexicalEditor,
} from 'lexical';
import type {Doc, Transaction, XmlElement, XmlText, YEvent} from 'yjs';

import {ImageNodeExtension} from './image-node.js';
import {HostAnchorNodeExtension} from './host-anchor-node.js';
import {MentionNodeExtension} from './mention-node.js';
import {
  $isIdentifiedBlock,
  SectionNodeExtension,
} from './section-node.js';

const noop = () => {};

/**
 * The V2 binding only uses awareness for cursors during sync. A headless
 * editor has no cursors, so an empty provider is enough.
 */
const headlessProvider = {
  awareness: {
    getLocalState: () => null,
    getStates: () => new Map(),
    off: noop,
    on: noop,
    setLocalState: noop,
    setLocalStateField: noop,
  },
  connect: noop,
  disconnect: noop,
  off: noop,
  on: noop,
} as unknown as Provider;

/**
 * The same extension set as the React editor. Keep these in sync: a server
 * that does not register a node the client writes cannot read or convert it.
 */
export function createHeadlessEditor(): LexicalEditor {
  return buildEditorFromExtensions(
    defineExtension({
      name: '@lexical-collab/server-headless',
      nodes: () => [AutoLinkNode],
      dependencies: [
        RichTextExtension,
        ListExtension,
        LinkExtension,
        TableExtension,
        MarkStateExtension,
        configExtension(BlockIdExtension, {
          $isIdentifiedBlock,
        }),
        MdastCommonMarkExtension,
        MdastGfmExtension,
        MdastExtension,
        ImageNodeExtension,
        HostAnchorNodeExtension,
        MentionNodeExtension,
        SectionNodeExtension,
      ],
    }),
  );
}

export type HeadlessBinding = {
  binding: BindingV2;
  dispose: () => void;
};

/**
 * Bind a headless editor to an existing Y.Doc using the same V2 document
 * layout as CollaborationPluginV2__EXPERIMENTAL.
 */
export function bindHeadlessDocument(
  editor: LexicalEditor,
  doc: Doc,
  id: string,
): HeadlessBinding {
  const binding = createBindingV2__EXPERIMENTAL(
    editor,
    id,
    doc,
    new Map([[id, doc]]),
  );

  const unregisterUpdate = editor.registerUpdateListener(
    ({
      prevEditorState,
      editorState,
      dirtyElements,
      dirtyLeaves,
      normalizedNodes,
      tags,
    }) => {
      if (tags.has(SKIP_COLLAB_TAG)) {
        return;
      }
      syncLexicalUpdateToYjsV2__EXPERIMENTAL(
        binding,
        headlessProvider,
        prevEditorState,
        editorState,
        dirtyElements,
        dirtyLeaves,
        normalizedNodes,
        tags,
      );
    },
  );

  const observer = (
    events: YEvent<XmlElement | XmlText>[],
    transaction: Transaction,
  ) => {
    if (transaction.origin !== binding) {
      syncYjsChangesToLexicalV2__EXPERIMENTAL(
        binding,
        headlessProvider,
        events,
        transaction,
        false,
      );
    }
  };
  binding.root.observeDeep(observer);

  // Load existing shared content into the headless Lexical state.
  syncYjsStateToLexicalV2__EXPERIMENTAL(binding, headlessProvider);

  return {
    binding,
    dispose: () => {
      unregisterUpdate();
      binding.root.unobserveDeep(observer);
    },
  };
}
