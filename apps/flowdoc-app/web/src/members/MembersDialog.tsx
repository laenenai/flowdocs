import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { searchPeople, type Person } from '../api/app';
import { useDocumentMembers } from './useDocumentMembers';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function focusableElements(dialog: HTMLDivElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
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
  const dialogRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const pendingPersonIdsRef = useRef(new Set<string>());
  const { members, canManage, loading, error, add, remove } =
    useDocumentMembers(documentId, currentPersonId);
  const [query, setQuery] = useState('');
  const [people, setPeople] = useState<Person[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [pendingPersonIds, setPendingPersonIds] = useState<Set<string>>(
    () => new Set(),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  useEffect(() => {
    if (!open) {
      return;
    }

    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const dialog = dialogRef.current;
    const firstControl = dialog
      ? focusableElements(dialog)[0]
      : undefined;
    (firstControl ?? dialog)?.focus();

    return () => {
      if (previousFocus?.isConnected) {
        previousFocus.focus();
      }
    };
  }, [open]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== 'Tab') {
      return;
    }

    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const controls = focusableElements(dialog);
    if (controls.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }

    const first = controls[0];
    const last = controls[controls.length - 1];
    const active = document.activeElement;
    const outside = !dialog.contains(active);
    if (event.shiftKey && (active === first || active === dialog || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  async function runMutation(
    personId: string,
    mutation: (id: string) => Promise<void>,
  ): Promise<void> {
    if (pendingPersonIdsRef.current.has(personId)) {
      return;
    }

    pendingPersonIdsRef.current.add(personId);
    setPendingPersonIds(new Set(pendingPersonIdsRef.current));
    try {
      await mutation(personId);
    } finally {
      pendingPersonIdsRef.current.delete(personId);
      if (mountedRef.current) {
        setPendingPersonIds(new Set(pendingPersonIdsRef.current));
      }
    }
  }

  if (!open) {
    return null;
  }

  const availablePeople = people.filter(
    (person) => !members.some((member) => member.id === person.id),
  );

  return (
    <div
      className="app-members-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="app-members-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Document members"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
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
          <p className="app-members-status" role="status">Loading members…</p>
        ) : members.length === 0 ? (
          <p className="app-members-status" role="status">No document members.</p>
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
                    disabled={pendingPersonIds.has(member.id)}
                    onClick={() => void runMutation(member.id, remove)}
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
              <p className="app-members-status" role="status">Searching…</p>
            ) : null}
            {searchError ? (
              <p className="app-members-error" role="alert">
                {searchError}
              </p>
            ) : null}
            {!searching && !searchError && query.trim() && availablePeople.length === 0 ? (
              <p className="app-members-status" role="status">No people found.</p>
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
                      disabled={pendingPersonIds.has(person.id)}
                      onClick={() => void runMutation(person.id, add)}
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
