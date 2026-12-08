import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  createDocumentFromTemplate,
  getAppConfig,
  getTemplate,
  listTemplates,
  type AppConfig,
  type DocumentSummary,
} from '../api/client';
import {
  describeTemplateError,
  groupTemplateBlocks,
  templateBlockSummary,
  templateLabel,
  templateScopeLabel,
} from '../api/templates';
import { localizedText } from '../api/text';
import type {
  TemplateBlockView,
  TemplateDetail,
  TemplateSection,
  TemplateSummary,
} from '../api/types';

type TemplateGalleryProps = {
  onClose: () => void;
  onCreated: (document: DocumentSummary) => void;
};

/** One manifest fetch for the selected card. */
type DetailState =
  | { status: 'loading' }
  | { status: 'ready'; detail: TemplateDetail }
  | { status: 'error'; message: string };

/** The pinned create-form controls; the e2e proof selects these. */
const TITLE_INPUT_ID = 'template-document-title';
const LOCALE_SELECT_ID = 'template-document-locale';

const CONFIG_ERROR = 'Could not load the app configuration.';
const BLANK_TITLE_ERROR = 'Enter a title for the new document.';

/** Preview rows for one block group, with the localized instructions. */
function TemplateBlockRows({ blocks }: { blocks: TemplateBlockView[] }) {
  if (blocks.length === 0) {
    return <p className="template-gallery-none muted">None.</p>;
  }

  return (
    <ul className="template-gallery-block-list">
      {blocks.map((block) => (
        <li className="template-gallery-block" key={block.key}>
          <div className="template-gallery-block-head">
            <span className="template-gallery-block-label">
              {block.label === '' ? block.key : block.label}
            </span>
            <span className="template-gallery-block-type">{block.type}</span>
          </div>
          {block.instructions !== null ? (
            <p className="template-gallery-block-instructions">
              {block.instructions}
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** The ordered section chips of a schema-2 manifest. */
function TemplateSectionChips({ sections }: { sections: TemplateSection[] }) {
  return (
    <ul className="template-gallery-section-list">
      {sections.map((section) => (
        <li className="template-gallery-section-chip" key={section.key}>
          {localizedText(section.label) || section.key}
        </li>
      ))}
    </ul>
  );
}

/** The manifest preview: instructions, section chips, block groups. */
function TemplatePreview({ detail }: { detail: TemplateDetail }) {
  const manifest = detail.manifest;
  const instructions =
    manifest.instructions === undefined
      ? null
      : localizedText(manifest.instructions);
  const sections = manifest.sections ?? [];
  const groups = groupTemplateBlocks(manifest);

  return (
    <div className="template-gallery-preview">
      {instructions !== null && instructions !== '' ? (
        <p className="template-gallery-instructions">{instructions}</p>
      ) : null}

      {sections.length > 0 ? (
        <div className="template-gallery-group">
          <h3>Sections ({sections.length})</h3>
          <TemplateSectionChips sections={sections} />
        </div>
      ) : null}

      <div className="template-gallery-group">
        <h3>Required blocks</h3>
        <TemplateBlockRows blocks={groups.required} />
      </div>

      <div className="template-gallery-group">
        <h3>Optional blocks</h3>
        <TemplateBlockRows blocks={groups.optional} />
      </div>
    </div>
  );
}

/**
 * The "New from template" modal on the documents page: the bucket's
 * published template cards, a preview of the selected manifest (section
 * labels and block instructions), and the create-from-template form. The
 * gallery owns its own fetching — the page only opens and closes it and
 * receives the created document through `onCreated`.
 */
export function TemplateGallery({ onClose, onCreated }: TemplateGalleryProps) {
  const headingId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  const [config, setConfig] = useState<AppConfig | null>(null);
  const [templates, setTemplates] = useState<TemplateSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  const [selected, setSelected] = useState<TemplateSummary | null>(null);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [detailAttempt, setDetailAttempt] = useState(0);

  const [titleDraft, setTitleDraft] = useState('');
  const [localeDraft, setLocaleDraft] = useState('en');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // The dialog itself takes focus when it opens.
  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  // The title field takes focus once the preview is ready, so the reader
  // can name the document while reading the blocks above it.
  useEffect(() => {
    if (detail?.status === 'ready') {
      titleRef.current?.focus();
    }
  }, [detail]);

  // The bucket comes from the BFF config; a config failure has its own
  // copy, template failures go through describeTemplateError.
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);

    void (async () => {
      let nextConfig: AppConfig;
      try {
        nextConfig = await getAppConfig();
      } catch {
        if (!cancelled) {
          setLoadError(CONFIG_ERROR);
        }
        return;
      }
      if (cancelled) {
        return;
      }
      setConfig(nextConfig);

      try {
        const nextTemplates = await listTemplates(nextConfig.bucket);
        if (!cancelled) {
          setTemplates(nextTemplates);
        }
      } catch (error: unknown) {
        if (!cancelled) {
          setLoadError(describeTemplateError(error));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  // Fetch the selected template's manifest; `detailAttempt` drives retries.
  useEffect(() => {
    if (selected === null) {
      return;
    }
    let cancelled = false;

    getTemplate(selected.id, selected.version)
      .then((fetched: TemplateDetail) => {
        if (!cancelled) {
          setDetail({ status: 'ready', detail: fetched });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setDetail({ status: 'error', message: describeTemplateError(error) });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selected, detailAttempt]);

  function retryLoad(): void {
    setLoadAttempt((attempt) => attempt + 1);
  }

  function selectTemplate(template: TemplateSummary): void {
    if (creating) {
      return;
    }
    setSelected(template);
    setTitleDraft('');
    setCreateError(null);
    setDetail({ status: 'loading' });
    setDetailAttempt((attempt) => attempt + 1);
  }

  function retryDetail(): void {
    if (creating) {
      return;
    }
    setCreateError(null);
    setDetail({ status: 'loading' });
    setDetailAttempt((attempt) => attempt + 1);
  }

  function clearSelection(): void {
    if (creating) {
      return;
    }
    setSelected(null);
    setDetail(null);
    setTitleDraft('');
    setCreateError(null);
    dialogRef.current?.focus();
  }

  // Escape closes the gallery — unless a create is in flight, which must
  // never be abandoned from the keyboard halfway through.
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape' && !creating) {
      event.preventDefault();
      onClose();
    }
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (creating || selected === null || config === null) {
      return;
    }

    const title = titleDraft.trim();
    if (title === '') {
      setCreateError(BLANK_TITLE_ERROR);
      titleRef.current?.focus();
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      const document = await createDocumentFromTemplate({
        bucket: config.bucket,
        title,
        templateId: selected.id,
        templateVersion: selected.version,
        locale: localeDraft,
      });
      onCreated(document);
      onClose();
    } catch (error: unknown) {
      setCreateError(describeTemplateError(error));
      setCreating(false);
    }
  }

  const selectedLabel =
    selected === null ? '' : templateLabel(selected) || selected.id;
  const loadingGallery = templates === null && loadError === null;

  return (
    <div className="template-gallery-overlay">
      <div
        ref={dialogRef}
        className="template-gallery-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-busy={loadingGallery}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="template-gallery-header">
          <h2 id={headingId}>New from template</h2>
          <button
            type="button"
            className="button button-small"
            onClick={onClose}
            disabled={creating}
          >
            Close
          </button>
        </header>

        <div className="template-gallery-body">
          {loadError !== null ? (
            <div className="banner banner-error" role="alert">
              <span>{loadError}</span>
              <button
                type="button"
                className="button button-small"
                onClick={retryLoad}
              >
                Try again
              </button>
            </div>
          ) : null}

          {loadingGallery ? (
            <div className="template-gallery-loading" aria-busy="true">
              Loading templates…
            </div>
          ) : null}

          {templates !== null && templates.length === 0 ? (
            <div className="template-gallery-empty">
              <p className="template-gallery-empty-title">No templates yet</p>
              <p className="template-gallery-empty-hint">
                No published templates are visible in this bucket. Run{' '}
                <code>
                  npm run templates:publish -- templates/vendor-policy/1.0.0.yaml
                  --scope deployment
                </code>{' '}
                from the repository root to publish the bundled template.
              </p>
            </div>
          ) : null}

          {templates !== null &&
          templates.length > 0 &&
          selected === null ? (
            <ul className="template-gallery-grid">
              {templates.map((template) => (
                <li key={`${template.id}@${template.version}`}>
                  <button
                    type="button"
                    className="template-gallery-card"
                    onClick={() => selectTemplate(template)}
                  >
                    <span className="template-gallery-card-head">
                      <span className="template-gallery-card-label">
                        {templateLabel(template) || template.id}
                      </span>
                      <span className="template-gallery-card-version">
                        v{template.version}
                      </span>
                    </span>
                    <span className="template-gallery-card-meta">
                      <span
                        className={`template-gallery-scope template-gallery-scope-${template.scope}`}
                      >
                        {templateScopeLabel(template.scope)}
                      </span>
                      <span>
                        {templateBlockSummary(
                          template.requiredCount,
                          template.optionalCount,
                        )}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          {selected !== null ? (
            <section
              className="template-gallery-detail"
              aria-label="Template preview"
            >
              <div className="template-gallery-detail-head">
                <button
                  type="button"
                  className="button button-small"
                  onClick={clearSelection}
                  disabled={creating}
                >
                  <span aria-hidden="true">←</span> Back to templates
                </button>
                <span className="template-gallery-detail-meta">
                  <span
                    className={`template-gallery-scope template-gallery-scope-${selected.scope}`}
                  >
                    {templateScopeLabel(selected.scope)}
                  </span>
                  <span>
                    {templateBlockSummary(
                      selected.requiredCount,
                      selected.optionalCount,
                    )}
                  </span>
                </span>
              </div>

              <h3 className="template-gallery-detail-title">
                Create from “{selectedLabel}”
              </h3>

              {detail === null || detail.status === 'loading' ? (
                <p className="template-gallery-preview-loading" role="status">
                  Loading preview…
                </p>
              ) : null}

              {detail?.status === 'error' ? (
                <div className="banner banner-error" role="alert">
                  <span>{detail.message}</span>
                  <button
                    type="button"
                    className="button button-small"
                    onClick={retryDetail}
                  >
                    Try again
                  </button>
                </div>
              ) : null}

              {detail?.status === 'ready' ? (
                <TemplatePreview detail={detail.detail} />
              ) : null}

              {detail?.status === 'ready' ? (
                <form
                  className="template-gallery-form"
                  aria-label="Create document from template"
                  onSubmit={handleCreate}
                >
                  <label className="field" htmlFor={TITLE_INPUT_ID}>
                    <span>Title</span>
                    <input
                      id={TITLE_INPUT_ID}
                      ref={titleRef}
                      type="text"
                      value={titleDraft}
                      onChange={(event) => setTitleDraft(event.target.value)}
                      placeholder="Q4 vendor policy"
                      maxLength={200}
                      disabled={creating}
                    />
                  </label>

                  <label className="field" htmlFor={LOCALE_SELECT_ID}>
                    <span>Locale</span>
                    <select
                      id={LOCALE_SELECT_ID}
                      value={localeDraft}
                      onChange={(event) => setLocaleDraft(event.target.value)}
                      disabled={creating}
                    >
                      <option value="en">English</option>
                      <option value="ar">العربية</option>
                    </select>
                  </label>

                  {createError !== null ? (
                    <p className="template-gallery-error" role="alert">
                      {createError}
                    </p>
                  ) : null}

                  <div className="template-gallery-form-actions">
                    <button
                      type="submit"
                      className="button button-primary"
                      disabled={creating}
                    >
                      {creating ? 'Creating…' : 'Create document'}
                    </button>
                  </div>
                </form>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
