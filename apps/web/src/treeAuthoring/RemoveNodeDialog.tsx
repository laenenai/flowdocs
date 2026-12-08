import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import type {ProjectedDocumentTreeSnapshot} from '../api';

export function DialogFrame({
  titleId,
  title,
  onCancel,
  busy = false,
  children,
}: {
  titleId: string;
  title: string;
  onCancel: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const previousFocus = useRef<Element | null>(null);
  // Capture before autoFocus runs; otherwise cleanup would focus the removed
  // confirmation button instead of the outline control that opened the dialog.
  if (previousFocus.current === null && typeof document !== 'undefined') {
    previousFocus.current = document.activeElement;
  }
  useEffect(() => () => {
    if (previousFocus.current instanceof HTMLElement) previousFocus.current.focus();
  }, []);

  function onKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && !busy) {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]',
      ) ?? [],
    );
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="tree-dialog-backdrop" role="presentation" onMouseDown={() => !busy && onCancel()}>
      <section
        ref={dialogRef}
        className="tree-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h2 id={titleId}>{title}</h2>
        {children}
      </section>
    </div>
  );
}

export function RemoveNodeDialog({
  snapshot,
  nodeId,
  busy = false,
  error,
  onCancel,
  onConfirm,
}: {
  snapshot: ProjectedDocumentTreeSnapshot;
  nodeId: string;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: (nodeId: string) => void;
}) {
  const node = snapshot.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined) return null;
  const descendants = new Set<string>();
  const pending = [nodeId];
  while (pending.length > 0) {
    const parentId = pending.shift()!;
    for (const child of snapshot.nodes.filter((candidate) => candidate.parentId === parentId)) {
      if (!descendants.has(child.id)) {
        descendants.add(child.id);
        pending.push(child.id);
      }
    }
  }
  const directChildren = snapshot.nodes.filter((candidate) => candidate.parentId === nodeId).length;
  const promote = node.authoring?.removal === 'promote';
  return (
    <DialogFrame titleId="remove-node-title" title={`Remove “${node.label}”?`} onCancel={onCancel} busy={busy}>
      <p id="remove-node-description">
        {promote
          ? `Remove this section and move ${directChildren} direct child${directChildren === 1 ? '' : 'ren'} to its parent?`
          : `Remove this section and its ${descendants.size} descendant${descendants.size === 1 ? '' : 's'}?`}
        {' '}Their content documents remain restorable for the configured retention window
        (default 90 days) unless a legal hold or earlier erasure applies. Erased content
        cannot be restored.
      </p>
      <p className="tree-dialog-warning">This structural removal cannot be undone by editing the outline.</p>
      {error ? <p className="tree-dialog-error" role="alert">{error}</p> : null}
      <div className="tree-dialog-actions">
        <button type="button" className="button" onClick={onCancel} disabled={busy}>Cancel</button>
        <button
          type="button"
          className="button button-danger"
          autoFocus
          disabled={busy}
          aria-describedby="remove-node-description"
          onClick={() => onConfirm(nodeId)}
        >
          {busy ? 'Removing…' : 'Remove section'}
        </button>
      </div>
    </DialogFrame>
  );
}
