import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $createParagraphNode,
  $getRoot,
  $getSelection,
  $isNodeSelection,
  $isRangeSelection,
  $isRootNode,
  COMMAND_PRIORITY_EDITOR,
  createCommand,
  type LexicalCommand,
  type LexicalEditor,
  type LexicalNode,
} from 'lexical';
import {useEffect, useRef, type JSX} from 'react';
import {$createHostAnchorNode} from './HostAnchorNode';
import {
  validateHostAnchorPayload,
  type HostAnchorConfig,
  type HostAnchorPayload,
} from './types';

/** Opens the host anchor create flow from the toolbar. */
export const INSERT_ANCHOR_COMMAND: LexicalCommand<'inline' | 'block'> =
  createCommand('INSERT_ANCHOR_COMMAND');

function $topLevelNode(node: LexicalNode): LexicalNode | null {
  let current: LexicalNode = node;
  while (true) {
    const parent = current.getParent();
    if (parent === null) {
      return null;
    }
    if ($isRootNode(parent)) {
      return current;
    }
    current = parent;
  }
}

function $insertInlineAnchor(node: LexicalNode): void {
  const selection = $getSelection();
  if (selection !== null) {
    selection.insertNodes([node]);
    return;
  }
  const paragraph = $createParagraphNode();
  paragraph.append(node);
  $getRoot().append(paragraph);
  paragraph.selectEnd();
}

function $insertBlockAnchor(node: LexicalNode): void {
  const selection = $getSelection();
  let currentBlock: LexicalNode | null = null;
  if ($isRangeSelection(selection)) {
    currentBlock = $topLevelNode(selection.anchor.getNode());
  } else if ($isNodeSelection(selection)) {
    const selected = selection.getNodes()[0];
    if (selected !== undefined) {
      currentBlock = $topLevelNode(selected);
    }
  }

  const root = $getRoot();
  if (currentBlock !== null && currentBlock.getParent() === root) {
    currentBlock.insertAfter(node);
    return;
  }
  // No movable current block (empty document, detached selection): append.
  root.append(node);
}

function insertHostAnchor(
  editor: LexicalEditor,
  anchor: HostAnchorPayload,
): void {
  editor.update(
    () => {
      const node = $createHostAnchorNode(anchor);
      if (anchor.display === 'inline') {
        $insertInlineAnchor(node);
      } else {
        $insertBlockAnchor(node);
      }
    },
    {discrete: true},
  );
  editor.focus();
}

export type HostAnchorPluginProps = {
  config?: HostAnchorConfig | null;
  readOnly?: boolean;
  authorizationGeneration?: number;
  authorizationToken?: string;
};

/**
 * Registers the toolbar command that runs the host's async create flow, then
 * validates and inserts the returned anchor. A cancelled (`null`) or rejected
 * create leaves the document untouched.
 */
export function HostAnchorPlugin({
  config,
  readOnly = false,
  authorizationGeneration = 0,
  authorizationToken,
}: HostAnchorPluginProps): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const creatingRef = useRef(false);
  const mountedRef = useRef(true);
  const epochRef = useRef({generation: authorizationGeneration,token: authorizationToken});
  epochRef.current = {generation: authorizationGeneration,token: authorizationToken};

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!config || readOnly) {
      return undefined;
    }
    return editor.registerCommand(
      INSERT_ANCHOR_COMMAND,
      (display) => {
        if (creatingRef.current) {
          return true;
        }
        creatingRef.current = true;
        const requestEpoch = {...epochRef.current};
        const selectedText = editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || selection.isCollapsed()) {
            return undefined;
          }
          const text = selection.getTextContent().trim();
          return text === '' ? undefined : text.slice(0, 300);
        });
        void config
          .create(
            selectedText === undefined
              ? {defaultDisplay: display}
              : {defaultDisplay: display, selectedText},
          )
          .then((payload) => {
            if (!mountedRef.current || payload === null ||
              epochRef.current.generation !== requestEpoch.generation ||
              epochRef.current.token !== requestEpoch.token) {
              return;
            }
            const validation = validateHostAnchorPayload(payload, config);
            if (!validation.ok) {
              return;
            }
            insertHostAnchor(editor, validation.anchor);
          })
          .catch(() => {
            // Rejections are treated as a cancelled host create flow. The
            // host renderer owns error reporting; the editor stays usable.
          })
          .finally(() => {
            creatingRef.current = false;
          });
        return true;
      },
      COMMAND_PRIORITY_EDITOR,
    );
  }, [authorizationGeneration,authorizationToken,config,editor,readOnly]);

  return null;
}
