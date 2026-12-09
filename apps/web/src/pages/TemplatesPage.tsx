import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  createDocumentFromTemplate,
  getTemplate,
  listBuckets,
  listTemplates,
  type BucketSummary,
  type TemplateDetail,
  type TemplateSummary,
} from '../api';
import {
  describeTemplateError,
  groupTemplateBlocks,
  localizedText,
  templateBlockSummary,
  templateLabel,
  templateScopeLabel,
  type TemplateBlockView,
} from '../templates';

/** One lazy manifest fetch per gallery card. */
type DetailEntry =
  | { status: 'loading' }
  | { status: 'ready'; detail: TemplateDetail }
  | { status: 'error'; error: string };

function cardKey(template: TemplateSummary): string {
  return `${template.id}@${template.version}`;
}

function TemplateBlockRows({ blocks }: { blocks: TemplateBlockView[] }) {
  if (blocks.length === 0) {
    return <p className="muted small-text">None.</p>;
  }

  return (
    <ul className="template-block-list">
      {blocks.map((block) => (
        <li key={block.key}>
          <span className="template-block-label">{block.label}</span>
          <span className="template-block-type">{block.type}</span>
          {block.instructions !== null ? (
            <p className="template-block-instructions">{block.instructions}</p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function TemplatesPage() {
  const navigate = useNavigate();
  const [buckets, setBuckets] = useState<BucketSummary[] | null>(null);
  const [bucket, setBucket] = useState('');
  const [templates, setTemplates] = useState<TemplateSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [details, setDetails] = useState<Record<string, DetailEntry>>({});
  const [openPreview, setOpenPreview] = useState<string | null>(null);
  const [openForm, setOpenForm] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [keyDraft, setKeyDraft] = useState('');
  const [locale, setLocale] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const titleRef = useRef<HTMLInputElement>(null);
  const triggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const requestedDetails = useRef<Set<string>>(new Set());
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    listBuckets()
      .then((next) => {
        if (cancelled) {
          return;
        }
        setBuckets(next);
        const preferred =
          next.find((entry) => entry.name === 'default') ?? next[0];
        setBucket(preferred?.name ?? '');
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(describeTemplateError(error));
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (bucket === '') {
      return;
    }
    let cancelled = false;
    setTemplates(null);
    setLoadError(null);

    listTemplates(bucket)
      .then((next) => {
        if (!cancelled) {
          setTemplates(next);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(describeTemplateError(error));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bucket, reloadKey]);

  useEffect(() => {
    if (openForm !== null) {
      titleRef.current?.focus();
    }
  }, [openForm]);

  function loadDetail(template: TemplateSummary) {
    const id = cardKey(template);
    if (requestedDetails.current.has(id)) {
      return;
    }
    requestedDetails.current.add(id);
    setDetails((previous) => ({
      ...previous,
      [id]: { status: 'loading' },
    }));

    getTemplate(template.id, template.version)
      .then((detail) => {
        if (!alive.current) {
          return;
        }
        setDetails((previous) => ({
          ...previous,
          [id]: { status: 'ready', detail },
        }));
      })
      .catch((error: unknown) => {
        if (!alive.current) {
          return;
        }
        requestedDetails.current.delete(id);
        setDetails((previous) => ({
          ...previous,
          [id]: { status: 'error', error: describeTemplateError(error) },
        }));
      });
  }

  function togglePreview(template: TemplateSummary) {
    const id = cardKey(template);
    if (openPreview === id) {
      setOpenPreview(null);
      return;
    }
    setOpenPreview(id);
    loadDetail(template);
  }

  function retryPreview(template: TemplateSummary) {
    const id = cardKey(template);
    requestedDetails.current.delete(id);
    loadDetail(template);
  }

  function openCreateForm(template: TemplateSummary) {
    const id = cardKey(template);
    if (openForm === id) {
      closeCreateForm();
      return;
    }
    setOpenForm(id);
    setOpenPreview(id);
    setTitle('');
    setKeyDraft('');
    setLocale('');
    setCreateError(null);
    loadDetail(template);
  }

  function closeCreateForm() {
    const id = openForm;
    setOpenForm(null);
    setCreateError(null);
    if (id !== null) {
      triggerRefs.current.get(id)?.focus();
    }
  }

  function handleFormKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === 'Escape' && !creating) {
      event.preventDefault();
      closeCreateForm();
    }
  }

  async function handleCreate(
    event: FormEvent<HTMLFormElement>,
    template: TemplateSummary,
  ) {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (creating) {
      return;
    }
    if (trimmedTitle === '') {
      setCreateError('Enter a title before creating the document.');
      titleRef.current?.focus();
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      const document = await createDocumentFromTemplate({
        bucket,
        title: trimmedTitle,
        ...(keyDraft.trim() === '' ? {} : { key: keyDraft.trim() }),
        templateId: template.id,
        templateVersion: template.version,
        ...(locale.trim() === '' ? {} : { locale: locale.trim() }),
      });
      navigate(`/doc/${document.id}`);
    } catch (error) {
      setCreateError(describeTemplateError(error));
      setCreating(false);
    }
  }

  return (
    <div className="app-shell">
      <header className="site-header">
        <Link to="/" className="back-link">
          <span aria-hidden="true">←</span> All documents
        </Link>
      </header>

      <main className="page">
        <div className="page-heading">
          <div>
            <h1>Templates</h1>
            <p className="muted">
              Start from a template to get the required blocks and review
              checklist in place.
            </p>
          </div>
          <label className="bucket-field">
            <span>Bucket</span>
            <select
              value={bucket}
              onChange={(event) => {
                setBucket(event.target.value);
                setOpenPreview(null);
                setOpenForm(null);
              }}
              disabled={buckets === null || buckets.length === 0}
              aria-label="Template bucket"
            >
              {buckets === null ? (
                <option value="">Loading…</option>
              ) : buckets.length === 0 ? (
                <option value="">No buckets</option>
              ) : (
                buckets.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.displayName ?? entry.name}
                  </option>
                ))
              )}
            </select>
          </label>
          {templates !== null && templates.length > 0 ? (
            <span className="count-pill">
              {templates.length}{' '}
              {templates.length === 1 ? 'template' : 'templates'}
            </span>
          ) : null}
          <Link className="button button-small" to="/templates/new">
            New template
          </Link>
        </div>

        {loadError ? (
          <div className="banner banner-error" role="alert">
            <span>Could not load templates. {loadError}</span>
            <button
              type="button"
              className="button button-small"
              onClick={() => setReloadKey((value) => value + 1)}
            >
              Retry
            </button>
          </div>
        ) : null}

        {templates === null && !loadError ? (
          <div
            className="template-grid"
            aria-busy="true"
            aria-label="Loading templates"
          >
            {[0, 1, 2].map((index) => (
              <div className="template-card template-card-skeleton" key={index}>
                <div className="skeleton-line skeleton-title" />
                <div className="skeleton-line skeleton-meta" />
                <div className="skeleton-line skeleton-meta" />
              </div>
            ))}
          </div>
        ) : null}

        {templates !== null && templates.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <h2>No templates yet</h2>
            <p className="muted">
              No published templates are visible in this scope. Create a
              document directly, or ask a bucket owner to publish a template.
            </p>
            <Link className="button button-primary" to="/">
              Back to documents
            </Link>
          </div>
        ) : null}

        {templates !== null && templates.length > 0 ? (
          <div className="template-grid">
            {templates.map((template, index) => {
              const id = cardKey(template);
              const detailEntry = details[id];
              const previewOpen = openPreview === id;
              const formOpen = openForm === id;
              const titleId = `template-title-${index}`;
              const previewId = `template-preview-${index}`;
              const formId = `template-create-${index}`;

              return (
                <article
                  className="template-card"
                  key={id}
                  aria-labelledby={titleId}
                >
                  <div className="template-card-head">
                    <h2 id={titleId}>{templateLabel(template)}</h2>
                    <span className="count-pill">v{template.version}</span>
                  </div>

                  <p className="template-meta">
                    <span
                      className={`template-scope template-scope-${template.scope}`}
                    >
                      {templateScopeLabel(template.scope)}
                    </span>
                    <span>
                      {templateBlockSummary(
                        template.requiredCount,
                        template.optionalCount,
                      )}
                    </span>
                  </p>

                  <div className="template-card-actions">
                    <button
                      type="button"
                      className="button button-quiet button-small"
                      aria-expanded={previewOpen}
                      aria-controls={previewId}
                      onClick={() => togglePreview(template)}
                    >
                      {previewOpen ? 'Hide preview' : 'Preview'}
                    </button>
                    <button
                      type="button"
                      className="button button-primary button-small"
                      ref={(node) => {
                        if (node === null) {
                          triggerRefs.current.delete(id);
                        } else {
                          triggerRefs.current.set(id, node);
                        }
                      }}
                      aria-expanded={formOpen}
                      aria-controls={formId}
                      onClick={() => openCreateForm(template)}
                      disabled={creating}
                    >
                      Use this template
                    </button>
                  </div>

                  {previewOpen ? (
                    <div
                      className="template-preview"
                      id={previewId}
                      aria-live="polite"
                    >
                      {detailEntry === undefined ||
                      detailEntry.status === 'loading' ? (
                        <p className="muted small-text">Loading preview…</p>
                      ) : detailEntry.status === 'error' ? (
                        <div className="template-preview-error" role="alert">
                          <p>{detailEntry.error}</p>
                          <button
                            type="button"
                            className="button button-small"
                            onClick={() => retryPreview(template)}
                          >
                            Retry preview
                          </button>
                        </div>
                      ) : (
                        <>
                          {detailEntry.detail.manifest.instructions !==
                          undefined ? (
                            <p className="template-instructions">
                              {localizedText(
                                detailEntry.detail.manifest.instructions,
                              )}
                            </p>
                          ) : null}
                          <div className="template-preview-group">
                            <h3>Required blocks</h3>
                            <TemplateBlockRows
                              blocks={
                                groupTemplateBlocks(
                                  detailEntry.detail.manifest,
                                ).required
                              }
                            />
                          </div>
                          <div className="template-preview-group">
                            <h3>Optional blocks</h3>
                            <TemplateBlockRows
                              blocks={
                                groupTemplateBlocks(
                                  detailEntry.detail.manifest,
                                ).optional
                              }
                            />
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}

                  {formOpen ? (
                    <form
                      className="template-create-form"
                      id={formId}
                      onSubmit={(event) => void handleCreate(event, template)}
                      onKeyDown={handleFormKeyDown}
                    >
                      <h3>New document from “{templateLabel(template)}”</h3>

                      <label className="bucket-field" htmlFor={`${formId}-title`}>
                        <span>Title</span>
                        <input
                          id={`${formId}-title`}
                          ref={titleRef}
                          type="text"
                          value={title}
                          onChange={(event) => setTitle(event.target.value)}
                          placeholder="Mutual NDA"
                          maxLength={200}
                          required
                          disabled={creating}
                        />
                      </label>

                      <label className="bucket-field" htmlFor={`${formId}-key`}>
                        <span>Key (optional)</span>
                        <input
                          id={`${formId}-key`}
                          type="text"
                          value={keyDraft}
                          onChange={(event) => setKeyDraft(event.target.value)}
                          placeholder="legal/mutual-nda"
                          disabled={creating}
                        />
                      </label>

                      <label
                        className="bucket-field"
                        htmlFor={`${formId}-locale`}
                      >
                        <span>Locale (optional)</span>
                        <input
                          id={`${formId}-locale`}
                          type="text"
                          value={locale}
                          onChange={(event) => setLocale(event.target.value)}
                          placeholder="en"
                          aria-describedby={`${formId}-locale-help`}
                          disabled={creating}
                        />
                      </label>
                      <p
                        className="muted small-text"
                        id={`${formId}-locale-help`}
                      >
                        A language tag such as en or ar. Defaults to the
                        template’s default locale.
                      </p>

                      {createError ? (
                        <p className="template-form-error" role="alert">
                          {createError}
                        </p>
                      ) : null}

                      <div className="template-form-actions">
                        <button
                          type="submit"
                          className="button button-primary button-small"
                          disabled={creating}
                        >
                          {creating ? 'Creating…' : 'Create document'}
                        </button>
                        <button
                          type="button"
                          className="button button-quiet button-small"
                          onClick={closeCreateForm}
                          disabled={creating}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : null}
                </article>
              );
            })}
          </div>
        ) : null}
      </main>
    </div>
  );
}
