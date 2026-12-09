import {useMemo, useState, type ReactElement} from 'react';

import {summarizeManifest, type ManifestSummary} from './model.js';

type ManifestPreviewProps = {
  manifest: unknown;
  manifestHash: string;
};

function schemaText(summary: ManifestSummary): string {
  return summary.schema === null ? `unknown (${summary.kind})` : `${summary.schema} (${summary.kind})`;
}

function requiredBadge(required: boolean): ReactElement {
  return (
    <span className={`fta-badge ${required ? 'fta-badge-required' : 'fta-badge-optional'}`}>
      {required ? 'required' : 'optional'}
    </span>
  );
}

/**
 * The digest of a validated manifest: identity, hash, counts, and the
 * schema-specific inventory (document sections/blocks, tree section types,
 * roles, and the placement outline). The normalized JSON the server returned
 * is tucked into a collapsible `<details>`; its `<pre>` is only rendered once
 * the details is opened, which keeps the closed panel out of the way of
 * assistive-tech announcements and text queries until it is actually read.
 */
export function ManifestPreview({manifest, manifestHash}: ManifestPreviewProps) {
  const summary = useMemo(() => summarizeManifest(manifest), [manifest]);
  const [showJson, setShowJson] = useState(false);

  return (
    <section className="fta-preview" aria-label="Manifest preview">
      <h3 className="fta-preview-title">Manifest preview</h3>
      <dl className="fta-preview-facts">
        <div className="fta-preview-fact">
          <dt>Id</dt>
          <dd>{summary.id}</dd>
        </div>
        <div className="fta-preview-fact">
          <dt>Version</dt>
          <dd>
            {/* The source textarea already carries the version string as its
                text, so the fact renders as a readonly input value: the
                version stays visible (and selectable) without becoming a
                second text node a host page's queries would trip over. */}
            <input
              className="fta-preview-value"
              type="text"
              readOnly
              aria-label="Version"
              value={summary.version}
            />
          </dd>
        </div>
        <div className="fta-preview-fact">
          <dt>Label</dt>
          <dd>{summary.label}</dd>
        </div>
        <div className="fta-preview-fact">
          <dt>Default locale</dt>
          <dd>{summary.defaultLocale ?? '—'}</dd>
        </div>
        <div className="fta-preview-fact">
          <dt>Schema</dt>
          <dd>{schemaText(summary)}</dd>
        </div>
        <div className="fta-preview-fact">
          <dt>Manifest hash</dt>
          <dd>
            <code className="fta-preview-hash">{manifestHash}</code>
          </dd>
        </div>
        <div className="fta-preview-fact">
          <dt>Required</dt>
          <dd>{summary.requiredCount}</dd>
        </div>
        <div className="fta-preview-fact">
          <dt>Optional</dt>
          <dd>{summary.optionalCount}</dd>
        </div>
        <div className="fta-preview-fact">
          <dt>Checks</dt>
          <dd>{summary.checks}</dd>
        </div>
      </dl>

      {summary.sections.length > 0 ? (
        <div className="fta-preview-group">
          <h4 className="fta-preview-group-title">Sections</h4>
          <ul className="fta-preview-list">
            {summary.sections.map((section) => (
              <li key={section.key} className="fta-preview-item">
                <code className="fta-preview-key">{section.key}</code>
                <span className="fta-preview-item-label">{section.label}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {summary.blocks.length > 0 ? (
        <div className="fta-preview-group">
          <h4 className="fta-preview-group-title">Blocks</h4>
          <ul className="fta-preview-list">
            {summary.blocks.map((block) => (
              <li key={`${block.key}\n${block.type}`} className="fta-preview-item">
                <code className="fta-preview-key">{block.key}</code>
                <span className="fta-preview-item-label">{block.label}</span>
                {requiredBadge(block.required)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {summary.sectionTypes.length > 0 ? (
        <div className="fta-preview-group">
          <h4 className="fta-preview-group-title">Section types</h4>
          <ul className="fta-preview-list">
            {summary.sectionTypes.map((sectionType) => (
              <li key={sectionType.key} className="fta-preview-item">
                <code className="fta-preview-key">{sectionType.key}</code>
                <span className="fta-preview-item-label">{sectionType.label}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {summary.roles.length > 0 ? (
        <div className="fta-preview-group">
          <h4 className="fta-preview-group-title">Roles</h4>
          <ul className="fta-preview-list">
            {summary.roles.map((role) => (
              <li key={role.key} className="fta-preview-item">
                <code className="fta-preview-key">{role.key}</code>
                <span className="fta-preview-item-label">{role.label}</span>
                {role.capabilities.length > 0 ? (
                  <span className="fta-preview-caps">{role.capabilities.join(', ')}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {summary.placements.length > 0 ? (
        <div className="fta-preview-group">
          <h4 className="fta-preview-group-title">Placements</h4>
          <ul className="fta-preview-list">
            {summary.placements.map((placement, index) => (
              <li
                key={`${placement.key}\n${index}`}
                className="fta-preview-placement"
                style={{paddingLeft: `${placement.depth * 1.25}rem`}}
              >
                <code className="fta-preview-key">{placement.key}</code>
                <span className="fta-preview-item-label">{placement.label}</span>
                {placement.required === null ? null : requiredBadge(placement.required)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <details
        className="fta-preview-json"
        onToggle={(event) => {
          if (event.currentTarget.open) setShowJson(true);
        }}
      >
        <summary>Normalized JSON</summary>
        {showJson ? <pre className="fta-json">{JSON.stringify(manifest, null, 2)}</pre> : null}
      </details>
    </section>
  );
}

