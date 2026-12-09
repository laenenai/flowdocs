import {useEffect, useId, useRef, useState, type ChangeEvent, type ReactNode} from 'react';

import {shouldOfferSchemaAssist} from './editor-utils.js';
import {manifestSchema} from './manifest-schema.js';
import {ManifestPreview} from './ManifestPreview.js';
import {authoringBody, describePublishError, localizedText, summarizeManifest, validateBody} from './model.js';
import {PublishDialog} from './PublishDialog.js';
import {SourceEditor} from './SourceEditor.js';
import type {
  BucketSummary,
  PublishedTemplate,
  TemplateAuthoringProps,
  TemplateScope,
  TemplateSourceError,
  TemplateSourceFormat,
  TemplateSummary,
} from './types.js';
import {manifestToYaml} from './yaml.js';

/**
 * The editor opens on a valid schema-1 tree so an author has a working
 * starting point in the default YAML format. It is ordinary source text:
 * every edit, validate, convert, and publish path treats it like any other
 * manifest, and the server re-validates whatever is finally submitted.
 */
const STARTER_SOURCE = `schema: 1
kind: tree
id: example/policy
version: 1.0.0
defaultLocale: en
label:
  en: Example policy
workflow:
  id: flowdoc/single-review
  version: 1
authoring:
  presence: optional
  removal: subtree
  addChildren: any
  minChildren: 0
  maxChildren: null
  renamable: true
  movable:
    reorder: true
    reparent: true
acl:
  owner:
    label:
      en: Owner
    capabilities: [read, comment, edit, review, manage_tree]
sectionTypes:
  overview:
    label:
      en: Overview
    content:
      kind: document
    review: required
    blocks:
      - key: summary
        type: paragraph
        label:
          en: Summary
        required: true
        instructions:
          en: Write a short summary of the policy.
    checks:
      - id: summary-filled
        kind: block_filled
        block: summary
        message: Fill in the summary before submitting.
tree:
  root:
    key: root
    type: overview
    label:
      en: Example policy
    authoring:
      presence: required
      removal: forbid
      addChildren: any
      minChildren: 0
      maxChildren: null
      renamable: true
      movable:
        reorder: false
        reparent: false
    children: []
`;

type ValidationPhase = 'idle' | 'validating' | 'valid' | 'invalid';
type PublishPhase = 'idle' | 'confirming' | 'publishing' | 'published';
type ErrorState =
  | {kind: 'message'; message: string}
  | {kind: 'errors'; errors: TemplateSourceError[]};
type ValidatedManifest = {manifest: unknown; manifestHash: string};

/** The `<option>` pin for the load-existing select: `${id}@${version}`. */
function loadOptionValue(id: string, version: string): string {
  return `${id}@${version}`;
}

function splitLoadValue(value: string): {id: string; version: string} | null {
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return null;
  return {id: value.slice(0, at), version: value.slice(at + 1)};
}

function loadOptionLabel(entry: TemplateSummary): string {
  const label = localizedText(entry.label);
  return label === '' ? `${entry.id} (${entry.version})` : `${label} — ${entry.id} (${entry.version})`;
}

function renderManifest(manifest: unknown, format: TemplateSourceFormat): string {
  return format === 'yaml' ? manifestToYaml(manifest) : JSON.stringify(manifest, null, 2);
}

/**
 * The FlowDoc template authoring surface: pick a bucket, load a saved
 * template or write source, validate it against the registry, and publish
 * through an explicit confirmation dialog. Validation state is client-side
 * gating only — the server re-validates on publish.
 */
export function TemplateAuthoring({client, initialBucket, onBack, onPublished}: TemplateAuthoringProps) {
  const [buckets, setBuckets] = useState<BucketSummary[]>([]);
  const [bucket, setBucket] = useState('');
  const [scope, setScope] = useState<TemplateScope>('bucket');
  const [format, setFormat] = useState<TemplateSourceFormat>('yaml');
  const [source, setSource] = useState(STARTER_SOURCE);
  const [validation, setValidation] = useState<ValidationPhase>('idle');
  const [validated, setValidated] = useState<ValidatedManifest | null>(null);
  const [publish, setPublish] = useState<PublishPhase>('idle');
  const [published, setPublished] = useState<PublishedTemplate | null>(null);
  const [error, setError] = useState<ErrorState | null>(null);
  const [templates, setTemplates] = useState<TemplateSummary[]>([]);
  const [loadKey, setLoadKey] = useState(0);
  const [validating, setValidating] = useState(false);
  const [loading, setLoading] = useState(false);

  const publishRef = useRef<HTMLButtonElement>(null);
  const restorePublishFocus = useRef(false);
  /** Bumped whenever the source/format changes; in-flight validation results from an older generation are dropped. */
  const validateGeneration = useRef(0);
  const bucketId = useId();
  const scopeId = useId();
  const formatId = useId();
  const sourceLabelId = useId();
  const sourceHintId = useId();
  const loadId = useId();

  /** Inline schema assistance is advisory and disabled above the large-source cutoff. */
  const assistEnabled = shouldOfferSchemaAssist(source);

  // Buckets load once; the chosen bucket seeds the saved-template list.
  useEffect(() => {
    let cancelled = false;
    client
      .listBuckets()
      .then((list) => {
        if (cancelled) return;
        const names = list.map((entry) => entry.name);
        setBuckets(list);
        setBucket(
          typeof initialBucket === 'string' && names.includes(initialBucket)
            ? initialBucket
            : names.includes('default')
              ? 'default'
              : (names[0] ?? ''),
        );
      })
      .catch(() => {
        if (!cancelled) setBuckets([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client, initialBucket]);

  // The saved-template list follows the chosen bucket; failures leave the
  // select usable rather than breaking the editor.
  useEffect(() => {
    if (bucket === '') return;
    let cancelled = false;
    client
      .listTemplates(bucket)
      .then((list) => {
        if (!cancelled) setTemplates(list);
      })
      .catch(() => {
        if (!cancelled) setTemplates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bucket, client]);

  /** Editing the source or format invalidates everything derived from it. */
  const invalidate = (): void => {
    validateGeneration.current += 1;
    setValidation('idle');
    setValidated(null);
    setError(null);
    setPublished(null);
    setPublish('idle');
  };

  const focusPublish = (): void => {
    publishRef.current?.focus();
  };

  useEffect(() => {
    if (publish === 'published' || (publish === 'idle' && restorePublishFocus.current)) {
      restorePublishFocus.current = false;
      focusPublish();
    }
  }, [publish]);

  const handleSourceChange = (value: string): void => {
    setSource(value);
    invalidate();
  };

  const handleFormatChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    setFormat(event.currentTarget.value as TemplateSourceFormat);
    invalidate();
  };

  const runValidation = async (
    sourceText: string,
    sourceFormat: TemplateSourceFormat,
  ): Promise<void> => {
    const generation = validateGeneration.current;
    setValidating(true);
    setValidation('validating');
    setError(null);
    try {
      const result = await client.validateTemplateSource(
        validateBody({source: sourceText, format: sourceFormat}),
      );
      // The request describes the source/format it was sent with; if either
      // changed while it was in flight, the result is stale and must not
      // re-enable Publish for content that was never validated.
      if (generation !== validateGeneration.current) return;
      if (result.valid) {
        setValidation('valid');
        setValidated({manifest: result.manifest, manifestHash: result.manifestHash});
      } else {
        setValidation('invalid');
        setValidated(null);
        setError({kind: 'errors', errors: result.errors});
      }
    } catch (caught) {
      if (generation !== validateGeneration.current) return;
      setValidation('idle');
      setValidated(null);
      setError({kind: 'message', message: describePublishError(caught)});
    } finally {
      setValidating(false);
    }
  };

  const handleValidate = (): void => {
    void runValidation(source, format);
  };

  const handleConvert = (): void => {
    if (
      validated === null ||
      validation !== 'valid' ||
      validating ||
      loading ||
      publish === 'publishing'
    ) {
      return;
    }
    const target: TemplateSourceFormat = format === 'yaml' ? 'json' : 'yaml';
    const text = renderManifest(validated.manifest, target);
    setSource(text);
    setFormat(target);
    invalidate();
    void runValidation(text, target);
  };

  const handlePublishOpen = (): void => {
    setError(null);
    setPublish('confirming');
  };

  const handleDialogCancel = (): void => {
    restorePublishFocus.current = true;
    setPublish('idle');
  };

  const handleConfirmPublish = async (): Promise<void> => {
    if (publish !== 'confirming') return;
    setPublish('publishing');
    try {
      const record = await client.publishTemplateSource(
        authoringBody({
          source,
          format,
          scope,
          bucket: scope === 'bucket' ? bucket : undefined,
        }),
      );
      setPublished(record);
      setPublish('published');
      setError(null);
    } catch (caught) {
      // Keep the dialog open so the guidance is read in context.
      setError({kind: 'message', message: describePublishError(caught)});
      setPublish('confirming');
    }
  };

  const handleLoadExisting = async (value: string): Promise<void> => {
    const parsed = splitLoadValue(value);
    if (parsed === null) return;
    const generation = validateGeneration.current;
    setLoading(true);
    try {
      const detail = await client.getTemplate(parsed.id, parsed.version);
      // Loading is another source replacement, so it follows the same
      // generation discipline as validation: newer author edits always win.
      if (generation !== validateGeneration.current) return;
      setSource(renderManifest(detail.manifest, format));
      invalidate();
      setLoadKey((key) => key + 1);
    } catch (caught) {
      if (generation !== validateGeneration.current) return;
      setError({kind: 'message', message: describePublishError(caught)});
    } finally {
      setLoading(false);
    }
  };

  const errorAlert: ReactNode =
    error === null ? null : (
      <div role="alert" className="fta-error">
        {error.kind === 'message' ? (
          error.message.split('\n').map((line, index) => (
            <p key={index} className="fta-error-line">
              {line}
            </p>
          ))
        ) : (
          <>
            <p className="fta-error-line">The template source is not valid yet. Fix the entries below and validate again.</p>
            <ul className="fta-error-list">
              {error.errors.map((item) => (
                <li key={`${item.path}\n${item.message}`} className="fta-error-item">
                  <code className="fta-error-path">{item.path}</code>
                  <span className="fta-error-message">{item.message}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    );

  const dialogOpen = publish === 'confirming' || publish === 'publishing';
  const publishing = publish === 'publishing';
  const missingBucket = scope === 'bucket' && bucket.trim() === '';
  const validatedSummary =
    dialogOpen && validated !== null ? summarizeManifest(validated.manifest) : null;

  return (
    <div className="fta-authoring">
      <aside className="fta-rail">
        <header className="fta-header">
          <h1>Template authoring</h1>
          <p>Validate and publish an immutable template version from YAML or JSON source.</p>
        </header>

        {publish === 'published' && published !== null ? (
          <div
            className="fta-published"
            role="status"
            aria-live="polite"
            aria-label="Publish result"
          >
            <p className="fta-published-text">
              Published {published.templateId}@{published.version}
            </p>
            <p>Scope: {published.scope}</p>
            <p>Manifest hash: <code>{published.manifestHash}</code></p>
            {onPublished !== undefined ? (
              <button
                type="button"
                className="fta-button fta-button-primary"
                onClick={() => onPublished(published)}
              >
                Continue
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="fta-row">
          <div className="fta-field">
            <label htmlFor={bucketId}>Bucket</label>
            <select
              id={bucketId}
              value={bucket}
              onChange={(event) => setBucket(event.currentTarget.value)}
              disabled={scope === 'deployment'}
            >
              {buckets.length === 0 ? <option value="">No buckets yet</option> : null}
              {buckets.map((entry) => (
                <option key={entry.name} value={entry.name}>
                  {entry.displayName ?? entry.name}
                </option>
              ))}
            </select>
          </div>
          <div className="fta-field">
            <label htmlFor={scopeId}>Scope</label>
            <select
              id={scopeId}
              value={scope}
              onChange={(event) => setScope(event.currentTarget.value as TemplateScope)}
            >
              <option value="bucket">Bucket</option>
              <option value="deployment">Deployment</option>
            </select>
          </div>
          <div className="fta-field">
            <label htmlFor={formatId}>Format</label>
            <select id={formatId} value={format} onChange={handleFormatChange}>
              <option value="yaml">YAML</option>
              <option value="json">JSON</option>
            </select>
          </div>
          <div className="fta-field fta-field-wide">
            <label htmlFor={loadId}>Load an existing template</label>
            <select
              id={loadId}
              key={loadKey}
              value=""
              onChange={(event) => void handleLoadExisting(event.currentTarget.value)}
              disabled={loading || publishing}
            >
              <option value="">
                {templates.length === 0 ? 'No saved templates' : 'Choose a template'}
              </option>
              {templates.map((entry) => (
                <option
                  key={loadOptionValue(entry.id, entry.version)}
                  value={loadOptionValue(entry.id, entry.version)}
                >
                  {loadOptionLabel(entry)}
                </option>
              ))}
            </select>
            <p className="fta-hint">After loading an existing template, change its id and version before publishing.</p>
          </div>
        </div>

        {missingBucket ? (
          <p className="fta-hint">Select a bucket before publishing a bucket template.</p>
        ) : null}

        <div className="fta-actions">
          <button
            type="button"
            className="fta-button"
            onClick={() => void handleValidate()}
            disabled={validating || publishing}
          >
            Validate
          </button>
          <button
            ref={publishRef}
            type="button"
            className="fta-button fta-button-primary"
            onClick={handlePublishOpen}
            disabled={validating || loading || publishing || validation !== 'valid' || missingBucket}
          >
            Publish
          </button>
          <button
            type="button"
            className="fta-button"
            onClick={handleConvert}
            disabled={validating || loading || publishing || validation !== 'valid'}
            title={validation === 'valid' ? undefined : 'Validate the source before converting.'}
          >
            {format === 'yaml' ? 'Convert to JSON' : 'Convert to YAML'}
          </button>
          {onBack !== undefined ? (
            <button type="button" className="fta-button fta-button-ghost" onClick={onBack}>
              Back
            </button>
          ) : null}
        </div>

        {dialogOpen ? null : errorAlert}

        {validation === 'valid' && validated !== null ? (
          <div role="status" aria-live="polite" aria-label="Validation result">
            <p>Template source is valid.</p>
            <ManifestPreview manifest={validated.manifest} manifestHash={validated.manifestHash} />
          </div>
        ) : null}
      </aside>

      <section className="fta-editor-pane">
        <label id={sourceLabelId}>Manifest source</label>
        <SourceEditor
          value={source}
          format={format}
          onChange={handleSourceChange}
          schema={manifestSchema}
          assistEnabled={assistEnabled}
          labelId={sourceLabelId}
          hintId={sourceHintId}
        />
        <p id={sourceHintId} className="fta-hint">
          {source.length} characters. Maximum source size: 256 KiB in UTF-8 bytes.{' '}
          {assistEnabled
            ? 'Inline suggestions and checks are advisory; Validate is authoritative.'
            : 'Inline suggestions are off for large sources.'}
        </p>
      </section>

      {dialogOpen ? (
        <PublishDialog
          busy={publish === 'publishing'}
          onCancel={handleDialogCancel}
          onConfirm={() => void handleConfirmPublish()}
        >
          {validatedSummary !== null ? (
            <p className="fta-dialog-summary">
              Publish {validatedSummary.id}@{validatedSummary.version} as a{' '}
              {scope === 'bucket' ? `bucket template in ${bucket}` : 'deployment-wide template'}.
            </p>
          ) : (
            <p className="fta-dialog-summary">Publish the validated manifest.</p>
          )}
          <p className="fta-dialog-warning">Published versions are immutable.</p>
          {errorAlert}
        </PublishDialog>
      ) : null}
    </div>
  );
}
