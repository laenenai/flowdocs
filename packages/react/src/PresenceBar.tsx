import type {JSX} from 'react';
import type {PresenceEntry} from './useCollaborationState';

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return '?';
  }
  if (parts.length === 1) {
    return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  }
  const first = Array.from(parts[0])[0] ?? '';
  const last = Array.from(parts[parts.length - 1])[0] ?? '';
  return `${first}${last}`.toUpperCase();
}

export function PresenceBar({users}: {users: PresenceEntry[]}): JSX.Element {
  return (
    <div aria-label="Collaborators" className="lce-presence">
      {users.length === 0 ? (
        <span className="lce-presence-empty">No collaborators</span>
      ) : (
        users.map((user) => (
          <span
            className="lce-presence-user"
            key={user.clientId}
            title={user.name}
          >
            <span
              aria-hidden="true"
              className="lce-presence-avatar"
              style={{backgroundColor: user.color}}
            >
              {getInitials(user.name)}
            </span>
            <span className="lce-presence-name">{user.name}</span>
          </span>
        ))
      )}
    </div>
  );
}
