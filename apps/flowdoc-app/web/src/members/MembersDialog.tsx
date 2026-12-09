import { useEffect, useId, useState } from 'react';
import { searchPeople, type Person } from '../api/app';
import { useDocumentMembers } from './useDocumentMembers';

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function MembersDialog({
  open,
  onClose,
  documentId,
  currentPersonId,
}: {
  open: boolean;
  onClose: () => void;
  documentId: string;
  currentPersonId: string;
}) {
  const searchId = useId();
  const { members, canManage, loading, error, add, remove } =
    useDocumentMembers(documentId, currentPersonId);
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState<Person[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  useEffect(() => {
    const searchQuery = query.trim();
    setSearchError(null);
    if (!open || !searchQuery) {
      setPeople([]);
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    setSearching(true);
    void searchPeople(searchQuery, controller.signal)
      .then((results) => {
        if (!controller.signal.aborted) {
          setPeople(results);
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setPeople([]);
          setSearchError(errorMessage(cause));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setSearching(false);
        }
      });

    return () => controller.abort();
  }, [open, query]);

  if (!open) {
    return null;
  }

  const availablePeople = people.filter(
    (person) => !members.some((member) => member.id === person.id),
  );

  return (
    <div className="app-members-overlay">
      <div
        className="app-members-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Document members"
      >
        <div className="app-members-header">
          <h2>Document members</h2>
          <button
            type="button"
            className="button button-small app-members-close"
            aria-label="Close"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        {error ? (
          <p className="app-members-error" role="alert">
            {error}
          </p>
        ) : null}

        {loading ? (
          <p className="app-members-status">Loading members…</p>
        ) : members.length === 0 ? (
          <p className="app-members-status">No document members.</p>
        ) : (
          <ul className="app-members-list">
            {members.map((member) => (
              <li className="app-members-member" key={member.id}>
                <div className="app-members-identity">
                  <span className="app-members-label">{member.label}</span>
                  <span className="app-members-detail">{member.detail}</span>
                </div>
                <span className="app-members-role">{member.role}</span>
                {member.id === currentPersonId ? (
                  <span className="app-members-you">You</span>
                ) : null}
                {canManage ? (
                  <button
                    type="button"
                    className="button button-small app-members-remove"
                    aria-label={`Remove ${member.label}`}
                    onClick={() => void remove(member.id)}
                  >
                    Remove
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {canManage ? (
          <div className="app-members-picker">
            <label className="field app-members-search" htmlFor={searchId}>
              Search people
              <input
                id={searchId}
                type="search"
                value={query}
                autoComplete="off"
                placeholder="Name or email"
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            {searching ? (
              <p className="app-members-status">Searching…</p>
            ) : null}
            {searchError ? (
              <p className="app-members-error" role="alert">
                {searchError}
              </p>
            ) : null}
            {!searching && !searchError && query.trim() && availablePeople.length === 0 ? (
              <p className="app-members-status">No people found.</p>
            ) : null}
            {availablePeople.length > 0 ? (
              <ul className="app-members-results">
                {availablePeople.map((person) => (
                  <li className="app-members-result" key={person.id}>
                    <div className="app-members-result-copy">
                      <span className="app-members-label">{person.label}</span>
                      <span className="app-members-result-detail">
                        {person.detail}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="button button-small"
                      aria-label={`Add ${person.label}`}
                      onClick={() => void add(person.id)}
                    >
                      Add
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
