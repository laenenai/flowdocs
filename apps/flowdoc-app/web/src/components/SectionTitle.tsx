import { useEffect, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent } from 'react';

export type SectionTitleProps = {
  level: 2 | 3;
  headingId: string;
  label: string;
  canEdit: boolean;
  busy: boolean;
  onSave: (label: string) => Promise<boolean>;
};

/**
 * A section heading that turns into a small title form for content editors.
 * The wrapper owns the section's `aria-labelledby` id, so the heading may be
 * swapped for the input without breaking the section's accessible name.
 */
export function SectionTitle({
  level,
  headingId,
  label,
  canEdit,
  busy,
  onSave,
}: SectionTitleProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(label);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const Heading = level === 2 ? 'h2' : 'h3';

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  function startEditing(): void {
    if (busy) return;
    setDraft(label);
    setError(null);
    setEditing(true);
  }

  function cancel(): void {
    setDraft(label);
    setError(null);
    setEditing(false);
  }

  async function submit(): Promise<void> {
    if (saving) return;
    const trimmed = draft.trim();
    if (trimmed === '') {
      setError('Title cannot be empty');
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const saved = await onSave(trimmed);
      if (saved) {
        setDraft(trimmed);
        setEditing(false);
      }
    } catch {
      // Keep the input open; the page owns the user-facing failure message.
    } finally {
      setSaving(false);
    }
  }

  // Only leaving the whole form saves. Moving between the input, Save, and
  // Cancel is still an edit in progress.
  function handleBlur(event: FocusEvent<HTMLFormElement>): void {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    void submit();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      void submit();
    }
  }

  if (!editing) {
    return (
      <div id={headingId} className="flowdoc-section-title">
        <Heading className="flowdoc-section-heading">{label}</Heading>
        {canEdit ? (
          <button
            type="button"
            className="section-title-edit"
            onClick={startEditing}
            disabled={busy}
          >
            Edit title {label}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div id={headingId} className="flowdoc-section-title">
      <form
        className="section-title-editor"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        onBlur={handleBlur}
      >
        <input
          ref={inputRef}
          className="flowdoc-section-title-input"
          aria-label="Section title"
          value={draft}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            if (error !== null) setError(null);
          }}
          onKeyDown={handleKeyDown}
          disabled={saving}
        />
        <button
          type="submit"
          className="button button-small"
          disabled={saving || busy}
        >
          Save
        </button>
        <button
          type="button"
          className="button button-small"
          onClick={cancel}
          onMouseDown={(event) => event.preventDefault()}
          disabled={saving}
        >
          Cancel
        </button>
        {error !== null ? (
          <p className="section-title-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </div>
  );
}
