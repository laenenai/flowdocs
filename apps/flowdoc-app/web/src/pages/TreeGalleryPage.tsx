import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { localizedText } from '../api/text';
import {
  createTree,
  describeTreeError,
  listTreeTemplates,
  listTrees,
  type TreeSummary,
  type TreeTemplate,
} from '../api/trees';

type LoadState = {
  templates: TreeTemplate[];
  trees: TreeSummary[];
};

function templateCounts(template: TreeTemplate): string {
  return `${template.requiredCount} required · ${template.optionalCount} optional`;
}

function splitPin(value: string): { id: string; version: string } | null {
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return null;
  return { id: value.slice(0, at), version: value.slice(at + 1) };
}

/**
 * The tree home: the template gallery, blank/structured creation, and the
 * existing trees. Creating always pins an exact template version; "New
 * document" pins the blank tree explicitly.
 */
export function TreeGalleryPage() {
  const navigate = useNavigate();
  const [loaded, setLoaded] = useState<LoadState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [templatePin, setTemplatePin] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([listTreeTemplates(), listTrees()])
      .then(([templates, trees]) => {
        if (!cancelled) setLoaded({ templates, trees });
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(describeTreeError(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedTemplate = useMemo(
    () => loaded?.templates.find((template) => `${template.id}@${template.version}` === templatePin) ?? null,
    [loaded, templatePin],
  );

  async function handleCreate(useTemplate: boolean): Promise<void> {
    if (creating) return;
    const trimmed = title.trim();
    if (trimmed === '') {
      setCreateError('Enter a title for the new FlowDoc.');
      return;
    }
    const pin = useTemplate && templatePin !== '' ? splitPin(templatePin) : null;
    if (useTemplate && pin === null) {
      setCreateError('Choose a FlowDoc Template to create from.');
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      const created = await createTree({
        title: trimmed,
        ...(pin === null ? {} : { templateId: pin.id, templateVersion: pin.version }),
      });
      navigate(`/doc/${created.id}`);
    } catch (error: unknown) {
      setCreateError(describeTreeError(error));
      setCreating(false);
    }
  }

  if (loadError !== null) {
    return (
      <main className="page tree-gallery-page">
        <div className="banner banner-error" role="alert">
          <h1>Could not load FlowDocs</h1>
          <p>{loadError}</p>
        </div>
      </main>
    );
  }

  return (
    <main className="page tree-gallery-page">
      <div className="page-heading">
        <div>
          <h1>FlowDocs</h1>
          <p className="muted">
            Open a FlowDoc, start blank, or begin from a structured
            FlowDoc Template.
          </p>
        </div>
        <div className="page-heading-actions">
          <Link className="button" to="/templates/new">
            New FlowDoc Template
          </Link>
        </div>
      </div>

      <section className="tree-create-section" aria-label="Create a FlowDoc">
        <div className="tree-create-fields">
          <label className="field" htmlFor="new-document-title">
            <span>Title</span>
            <input
              id="new-document-title"
              type="text"
              value={title}
              maxLength={200}
              placeholder="Launch plan"
              onChange={(event) => setTitle(event.currentTarget.value)}
            />
          </label>
          <label className="field" htmlFor="new-tree-template">
            <span>FlowDoc Template</span>
            <select
              id="new-tree-template"
              value={templatePin}
              onChange={(event) => setTemplatePin(event.currentTarget.value)}
            >
              <option value="">Blank FlowDoc</option>
              {(loaded?.templates ?? []).map((template) => {
                const value = `${template.id}@${template.version}`;
                return (
                  <option key={value} value={value}>
                    {localizedText(template.label)}
                  </option>
                );
              })}
            </select>
          </label>
        </div>
        <div className="tree-create-actions">
          <button
            type="button"
            className="button button-primary"
            disabled={creating}
            onClick={() => void handleCreate(false)}
          >
            {creating ? 'Creating…' : 'New FlowDoc'}
          </button>
          <button
            type="button"
            className="button"
            disabled={creating || selectedTemplate === null}
            onClick={() => void handleCreate(true)}
          >
            Create from FlowDoc Template
          </button>
        </div>
        {createError !== null ? (
          <div className="banner banner-error" role="alert">
            {createError}
          </div>
        ) : null}
      </section>

      <section className="tree-templates-section" aria-label="FlowDoc Templates">
        <h2>FlowDoc Templates</h2>
        {loaded === null ? (
          <div className="loading-panel" aria-busy="true">
            Loading templates…
          </div>
        ) : loaded.templates.length === 0 ? (
          <p className="muted">No published FlowDoc Templates are visible yet.</p>
        ) : (
          <ul className="tree-template-list">
            {loaded.templates.map((template) => (
              <li key={`${template.id}@${template.version}`} className="tree-template-card">
                <h3>{localizedText(template.label)}</h3>
                <p className="muted">
                  {template.id}@{template.version}
                </p>
                <p>{templateCounts(template)}</p>
                <button
                  type="button"
                  className="button button-small"
                  onClick={() => {
                    setTemplatePin(`${template.id}@${template.version}`);
                    document.getElementById('new-document-title')?.focus();
                  }}
                >
                  Use {localizedText(template.label)}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="tree-list-section" aria-label="Your FlowDocs">
        <h2>Your FlowDocs</h2>
        {loaded === null ? (
          <div className="loading-panel" aria-busy="true">
            Loading trees…
          </div>
        ) : loaded.trees.length === 0 ? (
          <p className="muted">No FlowDocs yet. Create the first one above.</p>
        ) : (
          <ul className="tree-list">
            {loaded.trees.map((tree) => (
              <li key={tree.id} className="tree-list-item">
                <Link className="tree-list-link" to={`/doc/${tree.id}`}>
                  {tree.title || 'Untitled FlowDoc'}
                </Link>
                <span className="muted">
                  {tree.bucket}/{tree.key}
                </span>
                <time dateTime={tree.updatedAt}>
                  {new Date(tree.updatedAt).toLocaleString()}
                </time>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
