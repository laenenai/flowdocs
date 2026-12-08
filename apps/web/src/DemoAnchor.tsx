import {
  useEffect,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type {HostAnchorRenderProps} from 'flowdoc';
import {
  ANCHOR_TYPES,
  resolveDemoAnchor,
  type DemoAnchorItem,
} from './demoAnchors';

type Resolution =
  | {status: 'loading'}
  | {status: 'ready'; item: DemoAnchorItem}
  | {status: 'missing'}
  | {status: 'error'};

function typeLabel(anchorType: string): string {
  return (
    ANCHOR_TYPES.find((definition) => definition.type === anchorType)?.label ??
    anchorType
  );
}

function statusLabel(status: Resolution['status']): string {
  switch (status) {
    case 'loading':
      return 'Loading…';
    case 'missing':
      return 'Not found';
    case 'error':
      return 'Unavailable';
    default:
      return '';
  }
}

function stopEvent(event: ReactMouseEvent<HTMLElement>) {
  // The node decorator's wrapper selects the anchor on click. Links and the
  // remove control need to keep their own behaviour, so they opt out.
  event.stopPropagation();
}

/**
 * Demo host renderer. In a real integration this component would call the
 * host's authorized anchor endpoint; here it calls the fake resolver. It is
 * deliberately defensive: unknown refs, backend failures, and unknown types
 * all degrade to label-based fallbacks instead of throwing.
 */
export function DemoAnchor({
  anchor,
  readOnly,
  remove,
  resolution: hostResolution,
}: HostAnchorRenderProps): JSX.Element {
  const [resolution, setResolution] = useState<Resolution>({
    status: 'loading',
  });
  const {anchorType, display, label, ref} = anchor;

  useEffect(() => {
    let cancelled = false;
    setResolution({status: 'loading'});

    resolveDemoAnchor(anchorType, ref)
      .then((item) => {
        if (cancelled) {
          return;
        }
        setResolution(
          item === null ? {status: 'missing'} : {status: 'ready', item},
        );
      })
      .catch(() => {
        if (cancelled) {
          return;
        }
        setResolution({status: 'error'});
      });

    return () => {
      cancelled = true;
    };
  }, [anchorType, ref]);

  const inline = display === 'inline';
  const baseClass = `demo-anchor demo-anchor-${
    inline ? 'inline' : 'card'
  } demo-anchor-${resolution.status}`;

  const removeButton =
    readOnly ? null : (
      <button
        aria-label={`Remove ${label} anchor`}
        className="demo-anchor-remove"
        onClick={(event) => {
          stopEvent(event);
          remove();
        }}
        title="Remove anchor"
        type="button"
      >
        ×
      </button>
    );

  if (resolution.status !== 'ready') {
    const message = statusLabel(resolution.status);
    const icon =
      resolution.status === 'loading'
        ? '…'
        : resolution.status === 'missing'
          ? '∅'
          : '!';

    if (inline) {
      return (
        <span
          aria-busy={resolution.status === 'loading'}
          className={baseClass}
          title={`${label} — ${message}`}
        >
          <span aria-hidden="true" className="demo-anchor-icon">
            {icon}
          </span>
          <span className="demo-anchor-title">{label}</span>
          <span className="demo-anchor-status">{message}</span>
          {removeButton}
        </span>
      );
    }

    return (
      <div
        aria-busy={resolution.status === 'loading'}
        className={baseClass}
        title={`${label} — ${message}`}
      >
        <span aria-hidden="true" className="demo-anchor-icon">
          {icon}
        </span>
        <span className="demo-anchor-copy">
          <span className="demo-anchor-title">{label}</span>
          <span className="demo-anchor-subtitle">{message}</span>
        </span>
        {removeButton}
      </div>
    );
  }

  const {item} = resolution;
  const displayTitle = inline ? label.trim() || item.title : item.title;
  const link = (
    <a
      className="demo-anchor-link"
      href={hostResolution?.url ?? '#'}
      aria-disabled={hostResolution?.url == null}
      onClick={(event) => {
        stopEvent(event);
        if (hostResolution?.url == null) event.preventDefault();
      }}
      rel="noreferrer noopener"
      target="_blank"
      title={`${item.title} — ${item.subtitle} (opens in a new tab)`}
    >
      <span aria-hidden="true" className="demo-anchor-icon">
        {item.icon}
      </span>
      <span className="demo-anchor-copy">
        <span className="demo-anchor-title">{item.title}</span>
        {inline ? null : (
          <span className="demo-anchor-subtitle">{item.subtitle}</span>
        )}
      </span>
      {inline ? null : (
        <span className="demo-anchor-type">{typeLabel(anchorType)}</span>
      )}
      <span aria-hidden="true" className="demo-anchor-open">
        ↗
      </span>
    </a>
  );

  if (inline) {
    return (
      <span className={baseClass}>
        {link}
        {removeButton}
      </span>
    );
  }

  return (
    <div className={baseClass}>
      {link}
      {removeButton}
    </div>
  );
}
