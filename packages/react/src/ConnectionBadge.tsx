import type {JSX} from 'react';
import type {EditorStatus} from './types';

const STATUS_LABEL: Record<EditorStatus, string> = {
  connected: 'Connected',
  connecting: 'Connecting',
  disconnected: 'Disconnected',
  unauthorized: 'Authentication failed',
};

export function ConnectionBadge({
  status,
  url,
}: {
  status: EditorStatus;
  url: string;
}): JSX.Element {
  return (
    <span
      aria-live="polite"
      className={`lce-connection lce-connection--${status}`}
      role="status"
      title={`Collaboration server: ${url}`}
    >
      <span aria-hidden="true" className="lce-connection-dot" />
      <span className="lce-connection-label">{STATUS_LABEL[status]}</span>
    </span>
  );
}
