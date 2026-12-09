import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import {createPortal} from 'react-dom';
import './block-menu.css';

export type BlockMenuKind =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'quote'
  | 'bullet'
  | 'number'
  | 'check'
  | 'divider'
  | 'table';

type BlockMenuMode = 'turn-into' | 'insert';

export type BlockMenuProps = {
  /** Viewport-relative point where the menu should open. */
  anchor: {left: number; top: number};
  /** Include the image upload action in insert mode. */
  includeImage?: boolean;
  /** `turn-into` converts the current selection, `insert` inserts after `anchor`. */
  mode: BlockMenuMode;
  onClose: () => void;
  onInsertImage?: () => void;
  onSelect: (kind: BlockMenuKind) => void;
  /** Control that toggles the menu; its clicks are handled by the caller. */
  triggerRef?: RefObject<HTMLElement | null>;
};

type BlockMenuItem = {
  kind: BlockMenuKind | 'image';
  label: string;
  shortcut: string;
};

const MENU_ITEMS: readonly BlockMenuItem[] = [
  {kind: 'paragraph', label: 'Paragraph', shortcut: '¶'},
  {kind: 'h1', label: 'Heading 1', shortcut: '#'},
  {kind: 'h2', label: 'Heading 2', shortcut: '##'},
  {kind: 'h3', label: 'Heading 3', shortcut: '###'},
  {kind: 'quote', label: 'Quote', shortcut: '>'},
  {kind: 'bullet', label: 'Bullet list', shortcut: '-'},
  {kind: 'number', label: 'Numbered list', shortcut: '1.'},
  {kind: 'check', label: 'Check list', shortcut: '[]'},
  {kind: 'divider', label: 'Divider', shortcut: '—'},
  {kind: 'table', label: 'Table', shortcut: '3×3'},
];

const IMAGE_ITEM: BlockMenuItem = {
  kind: 'image',
  label: 'Image',
  shortcut: 'Upload',
};

/** Smallest distance kept between the menu and the viewport edges. */
const VIEWPORT_MARGIN = 8;

/**
 * Block type picker shared by the main toolbar and the block gutter. It is
 * rendered in a portal on <body> with `position: fixed` so it can overlay the
 * editor from either place without being clipped by overflow containers.
 */
export function BlockMenu({
  anchor,
  includeImage = false,
  mode,
  onClose,
  onInsertImage,
  onSelect,
  triggerRef,
}: BlockMenuProps): JSX.Element {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const [position, setPosition] = useState(anchor);
  const items =
    mode === 'insert' && includeImage ? [...MENU_ITEMS, IMAGE_ITEM] : MENU_ITEMS;

  // The menu size is only known once it is mounted, so clamp into the
  // viewport after the first layout commit, before paint.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (menu === null) {
      return;
    }
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - VIEWPORT_MARGIN - menu.offsetWidth,
    );
    const maxTop = Math.max(
      VIEWPORT_MARGIN,
      window.innerHeight - VIEWPORT_MARGIN - menu.offsetHeight,
    );
    setPosition({
      left: Math.min(Math.max(anchor.left, VIEWPORT_MARGIN), maxLeft),
      top: Math.min(Math.max(anchor.top, VIEWPORT_MARGIN), maxTop),
    });
  }, [anchor.left, anchor.top]);

  useEffect(() => {
    // Remember where focus was before the menu took it so Escape can put it
    // back. The trigger is the fallback when focus was on <body>. StrictMode
    // re-runs this effect after the first item is focused, so never overwrite
    // the captured element with a node that already lives inside the menu.
    const active = document.activeElement;
    const menu = menuRef.current;
    if (!(active instanceof Node && menu !== null && menu.contains(active))) {
      restoreFocusRef.current = active instanceof HTMLElement ? active : null;
    }
    itemRefs.current[0]?.focus();
  }, []);

  useEffect(() => {
    const trigger = triggerRef?.current ?? null;
    const handlePointerDown = (event: MouseEvent): void => {
      const menu = menuRef.current;
      if (
        (menu !== null &&
          event.target instanceof Node &&
          menu.contains(event.target)) ||
        (trigger !== null &&
          event.target instanceof Node &&
          trigger.contains(event.target))
      ) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        const previous = restoreFocusRef.current;
        if (
          previous !== null &&
          previous !== document.body &&
          previous.isConnected
        ) {
          previous.focus();
        } else {
          triggerRef?.current?.focus();
        }
      }
    };

    document.addEventListener('mousedown', handlePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [onClose, triggerRef]);

  const focusItem = (index: number): void => {
    const next = (index + items.length) % items.length;
    itemRefs.current[next]?.focus();
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const currentIndex = itemRefs.current.findIndex(
      (item) => item === document.activeElement,
    );
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusItem(currentIndex < 0 ? 0 : currentIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusItem(currentIndex < 0 ? items.length - 1 : currentIndex - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusItem(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusItem(items.length - 1);
    }
    // Enter and Space activate the focused <button> natively, which calls
    // onSelect through the item's onClick handler.
  };

  return createPortal(
    <div
      aria-label={mode === 'turn-into' ? 'Turn into' : 'Insert block'}
      className="lce-block-menu"
      onBlur={(event) => {
        const next = event.relatedTarget;
        // Tab (or any focus move) out of the menu dismisses it.
        if (next instanceof Node && menuRef.current?.contains(next)) {
          return;
        }
        onClose();
      }}
      onKeyDown={handleMenuKeyDown}
      ref={menuRef}
      role="menu"
      style={{left: `${position.left}px`, top: `${position.top}px`}}
    >
      <div aria-hidden="true" className="lce-block-menu-heading">
        {mode === 'turn-into' ? 'Turn into' : 'Insert block'}
      </div>
      {items.map((item, index) => (
        <button
          className="lce-block-menu-item"
          key={item.kind}
          onClick={() => {
            if (item.kind === 'image') {
              onInsertImage?.();
            } else {
              onSelect(item.kind);
            }
          }}
          onMouseDown={(event) => {
            // Keep the editor selection intact while picking a block type.
            event.preventDefault();
          }}
          ref={(element) => {
            itemRefs.current[index] = element;
          }}
          role="menuitem"
          type="button"
        >
          <span className="lce-block-menu-label">{item.label}</span>
          <span aria-hidden="true" className="lce-block-menu-shortcut">
            {item.shortcut}
          </span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
