import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $isLinkNode,
  formatUrl,
  LinkNode,
  TOGGLE_LINK_COMMAND,
} from '@lexical/link';
import {$getNearestNodeOfType} from '@lexical/utils';
import {
  $getNodeByKey,
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_LOW,
  createCommand,
  mergeRegister,
  SELECTION_CHANGE_COMMAND,
  type LexicalCommand,
} from 'lexical';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
} from 'react';
import {createPortal} from 'react-dom';

import './link-editor.css';

/** Opens the link popover for the current selection from either toolbar. */
export const OPEN_LINK_EDITOR_COMMAND: LexicalCommand<void> = createCommand(
  'OPEN_LINK_EDITOR_COMMAND',
);

const VIEWPORT_MARGIN = 12;
const POPOVER_GAP = 8;

export type LinkEditorAnchor = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type LinkEditorPopoverProps = {
  initialUrl: string;
  anchor: LinkEditorAnchor;
  onApply: (url: string) => void;
  onRemove?: () => void;
  onClose: () => void;
};

/**
 * The visible half of the link editor. It is a fixed-position portal card so
 * it can sit next to the selection without escaping the editor's stacking
 * context. Escape and an outside click close it; the host decides what Apply
 * and Remove mean.
 */
export function LinkEditorPopover({
  initialUrl,
  anchor,
  onApply,
  onRemove,
  onClose,
}: LinkEditorPopoverProps): JSX.Element {
  const [value, setValue] = useState(initialUrl);
  const [position, setPosition] = useState({
    left: anchor.left,
    top: anchor.top + anchor.height + POPOVER_GAP,
  });
  const cardRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const element = cardRef.current;
    if (element === null) {
      return;
    }
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - VIEWPORT_MARGIN - width,
    );
    const below = anchor.top + anchor.height + POPOVER_GAP;
    const above = anchor.top - height - POPOVER_GAP;
    const left = Math.min(Math.max(VIEWPORT_MARGIN, anchor.left), maxLeft);
    const top = below + height > window.innerHeight - VIEWPORT_MARGIN && above > VIEWPORT_MARGIN
      ? above
      : below;
    setPosition({left, top});
  }, [anchor.height, anchor.left, anchor.top, anchor.width]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (trimmed === '') {
      return;
    }
    onApply(formatUrl(trimmed));
  };

  const openLink = () => {
    const trimmed = value.trim();
    if (trimmed !== '') {
      window.open(formatUrl(trimmed), '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div
      aria-label="Edit link"
      className="lce-link-editor"
      ref={cardRef}
      role="dialog"
      style={{left: `${position.left}px`, top: `${position.top}px`}}
    >
      <form className="lce-link-editor-form" onSubmit={submit}>
        <input
          aria-label="Link URL"
          className="lce-link-editor-input"
          onChange={(event) => setValue(event.target.value)}
          placeholder="https://"
          ref={inputRef}
          type="url"
          value={value}
        />
        <button
          className="lce-link-editor-button lce-link-editor-button--primary"
          disabled={value.trim() === ''}
          type="submit"
        >
          Apply
        </button>
        <button
          className="lce-link-editor-button"
          disabled={value.trim() === ''}
          onClick={openLink}
          type="button"
        >
          Open
        </button>
        {onRemove !== undefined ? (
          <button
            className="lce-link-editor-button lce-link-editor-button--danger"
            onClick={onRemove}
            type="button"
          >
            Remove
          </button>
        ) : null}
        <button
          aria-label="Close link editor"
          className="lce-link-editor-close"
          onClick={onClose}
          type="button"
        >
          ×
        </button>
      </form>
    </div>
  );
}

type LinkAtSelection = {
  key: string;
  url: string;
  rect: LinkEditorAnchor;
};

function anchorFromRect(rect: DOMRect): LinkEditorAnchor {
  return {
    height: rect.height,
    left: rect.left,
    top: rect.top,
    width: rect.width,
  };
}

/**
 * Opens the link editor when the caret enters a link (the playground
 * behaviour) and on demand from either toolbar. It edits the stored URL
 * directly for an existing link and creates one for a text selection.
 */
export function FloatingLinkEditor(): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const [state, setState] = useState<LinkAtSelection | null>(null);
  const dismissedKeyRef = useRef<string | null>(null);

  const readLink = useCallback((): LinkAtSelection | null => {
    const selection = window.getSelection();
    const range =
      selection !== null && selection.rangeCount > 0
        ? selection.getRangeAt(0)
        : null;
    const link = editor.getEditorState().read(() => {
      const lexicalSelection = $getSelection();
      if (!$isRangeSelection(lexicalSelection)) {
        return null;
      }
      const node = lexicalSelection.anchor.getNode();
      const parent = $getNearestNodeOfType(node, LinkNode);
      const linkNode = $isLinkNode(parent)
        ? parent
        : $isLinkNode(node)
          ? node
          : null;
      return linkNode === null
        ? null
        : {key: linkNode.getKey(), url: linkNode.getURL()};
    });
    if (link === null) {
      return null;
    }
    const element = editor.getElementByKey(link.key);
    const rect = element?.getBoundingClientRect() ?? range?.getBoundingClientRect();
    return rect === undefined || rect.width === 0
      ? null
      : {...link, rect: anchorFromRect(rect)};
  }, [editor]);

  const open = useCallback(() => {
    if (!editor.isEditable()) {
      return;
    }
    const existing = readLink();
    if (existing !== null) {
      dismissedKeyRef.current = null;
      setState(existing);
      return;
    }
    const anchorKey = editor.getEditorState().read(() => {
      const lexicalSelection = $getSelection();
      return $isRangeSelection(lexicalSelection)
        ? lexicalSelection.anchor.getNode().getKey()
        : null;
    });
    if (anchorKey === null) {
      return;
    }
    const rect = editor.getElementByKey(anchorKey)?.getBoundingClientRect();
    if (rect === undefined) {
      return;
    }
    setState({key: '', url: '', rect: anchorFromRect(rect)});
  }, [editor, readLink]);

  useEffect(() => {
    const refresh = () => {
      if (!editor.isEditable()) {
        return;
      }
      const existing = readLink();
      if (existing === null) {
        dismissedKeyRef.current = null;
        setState((current) => (current === null ? current : null));
        return;
      }
      if (dismissedKeyRef.current === existing.key) {
        return;
      }
      setState((current) =>
        current !== null && current.key === existing.key ? current : existing,
      );
    };

    return mergeRegister(
      editor.registerUpdateListener(() => refresh()),
      editor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        () => {
          refresh();
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(
        OPEN_LINK_EDITOR_COMMAND,
        () => {
          open();
          return true;
        },
        COMMAND_PRIORITY_LOW,
      ),
    );
  }, [editor, open, readLink]);

  const close = useCallback(() => {
    setState((current) => {
      if (current !== null && current.key !== '') {
        dismissedKeyRef.current = current.key;
      }
      return null;
    });
    editor.focus();
  }, [editor]);

  const apply = useCallback(
    (url: string) => {
      const key = state?.key ?? '';
      if (key !== '') {
        editor.update(
          () => {
            const node = $getNodeByKey(key);
            if ($isLinkNode(node)) {
              node.setURL(url);
            }
          },
          {discrete: true},
        );
      } else {
        editor.dispatchCommand(TOGGLE_LINK_COMMAND, url);
      }
      const linkKeyAfter = editor.getEditorState().read(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) {
          return null;
        }
        const node = selection.anchor.getNode();
        const parent = $getNearestNodeOfType(node, LinkNode);
        const linkNode = $isLinkNode(parent)
          ? parent
          : $isLinkNode(node)
            ? node
            : null;
        return linkNode?.getKey() ?? null;
      });
      setState(null);
      dismissedKeyRef.current = linkKeyAfter ?? (key === '' ? null : key);
      editor.focus();
    },
    [editor, state],
  );

  const remove = useCallback(() => {
    const key = state?.key ?? '';
    if (key !== '') {
      editor.update(
        () => {
          const node = $getNodeByKey(key);
          if ($isLinkNode(node)) {
            const children = node.getChildren();
            if (children.length === 0) {
              node.remove();
            } else {
              node.replace(children[0]);
              let previous = children[0];
              for (const child of children.slice(1)) {
                previous.insertAfter(child);
                previous = child;
              }
            }
          }
        },
        {discrete: true},
      );
    }
    setState(null);
    dismissedKeyRef.current = null;
    editor.focus();
  }, [editor, state]);

  if (state === null) {
    return null;
  }

  return createPortal(
    <LinkEditorPopover
      anchor={state.rect}
      initialUrl={state.url}
      onApply={apply}
      onClose={close}
      onRemove={state.key === '' ? undefined : remove}
    />,
    document.body,
  );
}
