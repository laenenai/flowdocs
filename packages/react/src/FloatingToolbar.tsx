import {formatUrl, TOGGLE_LINK_COMMAND} from '@lexical/link';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $getSelection,
  $isRangeSelection,
  FORMAT_TEXT_COMMAND,
  type TextFormatType,
} from 'lexical';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {createPortal} from 'react-dom';
import {INSERT_ANCHOR_COMMAND} from './anchors/HostAnchorPlugin';
import {useHostAnchorContext} from './anchors/HostAnchorContext';
import './floating-toolbar.css';

/** Gap between the top of the selection rectangle and the toolbar. */
const TOOLBAR_OFFSET = 48;
/** Smallest distance kept between the toolbar and the viewport edges. */
const VIEWPORT_MARGIN = 8;

type FloatingToolbarState = {
  bold: boolean;
  /** Viewport-relative horizontal center of the selection rectangle. */
  center: number;
  code: boolean;
  italic: boolean;
  strikethrough: boolean;
  /** Viewport-relative top edge of the toolbar. */
  top: number;
  underline: boolean;
};

export type FloatingToolbarProps = {
  onAddComment?: () => void;
};

type FloatingToolbarButtonProps = {
  active?: boolean;
  children: ReactNode;
  label: string;
  onClick: () => void;
};

function FloatingToolbarButton({
  active,
  children,
  label,
  onClick,
}: FloatingToolbarButtonProps): JSX.Element {
  const className = active
    ? 'lce-floating-toolbar-button lce-floating-toolbar-button--active'
    : 'lce-floating-toolbar-button';

  return (
    <button
      aria-label={label}
      aria-pressed={active}
      className={className}
      onClick={onClick}
      title={label}
      type="button"
    >
      {children}
    </button>
  );
}

/**
 * A compact formatting toolbar that floats above the current non-collapsed
 * text selection. Rendered in a portal on <body> so it can overlay the page
 * with `position: fixed`; hidden for collapsed selections, selections outside
 * the editor root, and zero-size selection rectangles.
 */
export function FloatingToolbar({
  onAddComment,
}: FloatingToolbarProps): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const {config: anchorConfig, readOnly} = useHostAnchorContext();
  const [state, setState] = useState<FloatingToolbarState | null>(null);
  const [left, setLeft] = useState(0);
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  const update = useCallback((): void => {
    const rootElement = editor.getRootElement();
    const domSelection = window.getSelection();

    if (
      rootElement === null ||
      domSelection === null ||
      domSelection.rangeCount === 0 ||
      domSelection.isCollapsed
    ) {
      setState(null);
      return;
    }

    const range = domSelection.getRangeAt(0);
    if (
      !rootElement.contains(range.startContainer) ||
      !rootElement.contains(range.endContainer)
    ) {
      setState(null);
      return;
    }

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setState(null);
      return;
    }

    const rootRect = rootElement.getBoundingClientRect();
    const aboveTop = rect.top - TOOLBAR_OFFSET;
    // Above the first line the toolbar would cover the main toolbar (or
    // leave the viewport), so drop below the selection instead. Either
    // way, keep the toolbar inside an 8px viewport margin.
    const top = Math.max(
      aboveTop < Math.max(rootRect.top, VIEWPORT_MARGIN)
        ? rect.bottom + VIEWPORT_MARGIN
        : aboveTop,
      VIEWPORT_MARGIN,
    );

    setState(
      editor.getEditorState().read(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || selection.isCollapsed()) {
          return null;
        }
        return {
          bold: selection.hasFormat('bold'),
          center: rect.left + rect.width / 2,
          code: selection.hasFormat('code'),
          italic: selection.hasFormat('italic'),
          strikethrough: selection.hasFormat('strikethrough'),
          top,
          underline: selection.hasFormat('underline'),
        } satisfies FloatingToolbarState;
      }),
    );
  }, [editor]);

  // The toolbar width is only measurable once it is in the DOM, so the
  // horizontal clamp runs after every position commit, before paint.
  useLayoutEffect(() => {
    if (state === null) {
      return;
    }
    const element = toolbarRef.current;
    if (element === null) {
      return;
    }
    const width = element.offsetWidth;
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - VIEWPORT_MARGIN - width,
    );
    setLeft(
      Math.min(Math.max(state.center - width / 2, VIEWPORT_MARGIN), maxLeft),
    );
  }, [state]);

  useEffect(() => {
    update();

    document.addEventListener('selectionchange', update);
    window.addEventListener('resize', update);
    // Capture phase so scrolling inner containers (comments panel, table
    // wrappers) repositions the toolbar as well.
    window.addEventListener('scroll', update, true);
    const unregisterUpdateListener = editor.registerUpdateListener(() => {
      update();
    });
    // Reposition when the editor box itself reflows (panel toggles, content
    // growth, font swaps) even when no selection, scroll, or resize event
    // fires.
    const rootElement = editor.getRootElement();
    const resizeObserver = new ResizeObserver(() => {
      update();
    });
    if (rootElement !== null) {
      resizeObserver.observe(rootElement);
    }

    return () => {
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      resizeObserver.disconnect();
      unregisterUpdateListener();
    };
  }, [editor, update]);

  const toggleFormat = (format: TextFormatType) => {
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, format);
  };

  const addLink = () => {
    const input = window.prompt('Link URL');
    if (input === null) {
      return;
    }
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      return;
    }
    editor.dispatchCommand(TOGGLE_LINK_COMMAND, formatUrl(trimmed));
  };

  if (state === null) {
    return null;
  }

  return createPortal(
    <div
      aria-label="Text formatting"
      className="lce-floating-toolbar"
      onMouseDown={(event) => {
        // Keep the editor selection while pressing a toolbar control.
        event.preventDefault();
      }}
      ref={toolbarRef}
      role="toolbar"
      style={{left: `${left}px`, top: `${state.top}px`}}
    >
      <FloatingToolbarButton
        active={state.bold}
        label="Bold"
        onClick={() => toggleFormat('bold')}
      >
        <strong aria-hidden="true">B</strong>
      </FloatingToolbarButton>
      <FloatingToolbarButton
        active={state.italic}
        label="Italic"
        onClick={() => toggleFormat('italic')}
      >
        <em aria-hidden="true">I</em>
      </FloatingToolbarButton>
      <FloatingToolbarButton
        active={state.underline}
        label="Underline"
        onClick={() => toggleFormat('underline')}
      >
        <span aria-hidden="true" className="lce-toolbar-underline">
          U
        </span>
      </FloatingToolbarButton>
      <FloatingToolbarButton
        active={state.strikethrough}
        label="Strikethrough"
        onClick={() => toggleFormat('strikethrough')}
      >
        <span aria-hidden="true" className="lce-toolbar-strikethrough">
          S
        </span>
      </FloatingToolbarButton>
      <FloatingToolbarButton
        active={state.code}
        label="Inline code"
        onClick={() => toggleFormat('code')}
      >
        <span aria-hidden="true" className="lce-toolbar-code">
          &lt;/&gt;
        </span>
      </FloatingToolbarButton>
      <FloatingToolbarButton label="Add link" onClick={addLink}>
        <span aria-hidden="true">↗</span>
      </FloatingToolbarButton>
      {anchorConfig !== null && !readOnly ? (
        <FloatingToolbarButton
          label="Insert anchor"
          onClick={() =>
            editor.dispatchCommand(INSERT_ANCHOR_COMMAND, 'inline')
          }
        >
          <span aria-hidden="true">🔗</span>
        </FloatingToolbarButton>
      ) : null}
      {onAddComment ? (
        <FloatingToolbarButton label="Add comment" onClick={onAddComment}>
          <span aria-hidden="true">💬</span>
        </FloatingToolbarButton>
      ) : null}
    </div>,
    document.body,
  );
}
