// @vitest-environment jsdom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';

// The authoring tests drive the source editor through a labelled textarea
// test double with the same value/onChange/format contract, so jsdom never
// needs CodeMirror and the `Manifest source` selectors keep working.
vi.mock('./SourceEditor.js', () => ({
  SourceEditor: ({
    value,
    onChange,
    format,
    assistEnabled,
  }: {
    value: string;
    onChange: (value: string) => void;
    format: string;
    assistEnabled: boolean;
  }) => (
    <textarea
      aria-label="Manifest source"
      data-format={format}
      data-assist={String(assistEnabled)}
      autoCapitalize="off"
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  ),
}));

import {TemplateAuthoring} from './TemplateAuthoring.js';
import {TemplateAuthoringHttpError} from './errors.js';
import type {
  PublishedTemplate,
  TemplateAuthoringClient,
  TemplateDetail,
  TemplateSummary,
  TemplateValidationResult,
} from './types.js';

// The repo has no @testing-library/jest-dom dependency; register the single
// DOM matcher these assertions need (the brief writes `toBeDisabled()`
// directly) so the checks run against the real `:disabled` state.
expect.extend({
  toBeDisabled(received: unknown) {
    const pass = received instanceof HTMLElement && received.matches(':disabled');
    return {
      pass,
      message: () => `expected element to ${pass ? 'not be' : 'be'} disabled`,
    };
  },
});

declare module 'vitest' {
  interface Assertion<R extends void | Promise<void> = void, T = unknown> {
    toBeDisabled(): R;
  }
}

const TREE_MANIFEST = {
  schema: 1,
  kind: 'tree',
  id: 'test-policy',
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: 'Test policy'},
  sectionTypes: {
    overview: {
      label: {en: 'Overview'},
      review: 'required',
      blocks: [
        {key: 'summary', type: 'paragraph', label: {en: 'Summary'}, required: true},
      ],
      checks: [
        {id: 'summary-filled', kind: 'block_filled', block: 'summary', message: 'Fill it'},
      ],
    },
  },
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: ['read', 'edit']},
  },
  tree: {
    root: {
      key: 'root',
      type: 'overview',
      label: {en: 'Test policy'},
      children: [{key: 'summary', type: 'overview', label: {en: 'Summary'}, children: []}],
    },
  },
};

const SOURCE = '{"schema":1,"id":"test-policy","version":"1.0.0"}';

const summary = (): TemplateSummary => ({
  id: 't', version: '1.0.0', scope: 'bucket', label: 'T',
  requiredCount: 1, optionalCount: 0,
});

const client = {
  listBuckets: vi.fn().mockResolvedValue([{name: 'default'}]),
  listTemplates: vi.fn().mockResolvedValue([]),
  getTemplate: vi.fn(),
  validateTemplateSource: vi.fn().mockResolvedValue({
    valid: true,
    manifest: TREE_MANIFEST,
    manifestHash: 'abc123',
  }),
  publishTemplateSource: vi.fn().mockResolvedValue({
    templateId: 'test-policy', version: '1.0.0', scope: 'bucket', bucket: 'default',
    status: 'published', label: 'Test policy', manifestHash: 'abc123', schemaVersion: 1,
  }),
} satisfies TemplateAuthoringClient;

beforeEach(() => {
  vi.clearAllMocks();
  client.validateTemplateSource.mockResolvedValue({
    valid: true,
    manifest: TREE_MANIFEST,
    manifestHash: 'abc123',
  });
});

afterEach(cleanup);

describe('TemplateAuthoring', () => {
  it('loads buckets and validates a manifest', async () => {
    render(<TemplateAuthoring client={client} />);
    expect(await screen.findByRole('option', {name: 'default'})).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    expect(await screen.findByText('test-policy')).toBeTruthy();
    const preview = screen.getByLabelText('Manifest preview');
    expect(within(preview).getByText('1.0.0')).toBeTruthy();
    expect(within(preview).getByText('Overview')).toBeTruthy();
    expect(within(preview).getAllByText('Summary').length).toBeGreaterThan(0);
    expect(within(preview).getByText('summary-filled')).toBeTruthy();
    expect(within(preview).getByText('block_filled')).toBeTruthy();
    expect(within(preview).getByText('Owner')).toBeTruthy();
    expect(screen.getByText('abc123')).toBeTruthy();
  });

  it('opens on a schema-1 tree starter', () => {
    render(<TemplateAuthoring client={client} />);
    const source = screen.getByLabelText('Manifest source') as HTMLTextAreaElement;
    expect(source.value).toContain('schema: 1');
    expect(source.value).toContain('kind: tree');
    expect(source.value).toContain('sectionTypes:');
    expect(source.value).not.toContain('schema: 2');
    expect(source.value).not.toContain('schema: 3');
  });

  it('keeps the controls in a rail beside the editor', () => {
    render(<TemplateAuthoring client={client} />);
    const rail = screen.getByRole('complementary');
    expect(within(rail).getByLabelText('Bucket')).toBeTruthy();
    expect(within(rail).getByRole('button', {name: 'Validate'})).toBeTruthy();
    expect(within(rail).getByRole('button', {name: 'Publish'})).toBeTruthy();
    expect(within(rail).queryByLabelText('Manifest source')).toBeNull();
    expect(screen.getByLabelText('Manifest source')).toBeTruthy();
  });

  it('shows a path-qualified error and disables Publish', async () => {
    client.validateTemplateSource.mockResolvedValueOnce({valid: false, errors: [{path: '$.version', message: 'bad version'}]});
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    expect(await screen.findByText('$.version')).toBeTruthy();
    expect(await screen.findByText('bad version')).toBeTruthy();
    expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
  });

  it('clears the valid state when the source changes', async () => {
    render(<TemplateAuthoring client={client} />);
    const source = screen.getByLabelText('Manifest source');
    fireEvent.change(source, {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    expect(screen.getByRole('button', {name: 'Publish'})).not.toBeDisabled();
    fireEvent.change(source, {target: {value: `${SOURCE} `}});
    expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
  });

  it('drops a validation result that resolves after the source changes', async () => {
    let resolveValidation: ((result: TemplateValidationResult) => void) | undefined;
    client.validateTemplateSource.mockImplementationOnce(
      () =>
        new Promise<TemplateValidationResult>((resolve) => {
          resolveValidation = resolve;
        }),
    );
    render(<TemplateAuthoring client={client} />);
    const source = screen.getByLabelText('Manifest source');
    fireEvent.change(source, {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    expect(resolveValidation).toBeDefined();
    // Edit while the validation request is still in flight.
    fireEvent.change(source, {target: {value: `${SOURCE} `}});
    resolveValidation?.({
      valid: true,
      manifest: {schema: 1, id: 'test-policy', version: '1.0.0', label: 'Test policy'},
      manifestHash: 'abc123',
    });
    // The stale request settles (Validate re-enables) but its result is
    // dropped: no preview appears and Publish stays gated on nothing.
    await waitFor(() => expect(screen.getByRole('button', {name: 'Validate'})).not.toBeDisabled());
    expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
    expect(screen.queryByText('test-policy')).toBeNull();
    expect(screen.queryByText('abc123')).toBeNull();
  });

  it('loads an existing template as YAML by default', async () => {
    client.listTemplates.mockResolvedValueOnce([summary()]);
    client.getTemplate.mockResolvedValueOnce({
      templateId: 't',
      version: '1.0.0',
      scope: 'bucket',
      label: 'T',
      manifest: {schema: 1, kind: 'tree', id: 't', version: '1.0.0'},
    });
    render(<TemplateAuthoring client={client} />);
    const option = await screen.findByRole('option', {name: /1\.0\.0/});
    fireEvent.change(screen.getByLabelText('Load an existing template'), {
      target: {value: option.getAttribute('value')},
    });
    await waitFor(() =>
      expect((screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value).toContain('schema: 1'),
    );
    const source = screen.getByLabelText('Manifest source') as HTMLTextAreaElement;
    expect(source.value).toContain('id: t');
    expect(source.value).not.toContain('"schema"');
    expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('yaml');
  });

  it('loads an existing template as pretty JSON when JSON is selected', async () => {
    client.listTemplates.mockResolvedValueOnce([summary()]);
    client.getTemplate.mockResolvedValueOnce({
      templateId: 't',
      version: '1.0.0',
      scope: 'bucket',
      label: 'T',
      manifest: {schema: 1, kind: 'tree', id: 't', version: '1.0.0'},
    });
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Format'), {target: {value: 'json'}});
    const option = await screen.findByRole('option', {name: /1\.0\.0/});
    fireEvent.change(screen.getByLabelText('Load an existing template'), {
      target: {value: option.getAttribute('value')},
    });
    await waitFor(() =>
      expect((screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value).toContain('"schema": 1'),
    );
    expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('json');
  });

  it('discards a load whose format changed while it was pending', async () => {
    let resolveTemplate: ((detail: TemplateDetail) => void) | undefined;
    client.listTemplates.mockResolvedValueOnce([summary()]);
    client.getTemplate.mockImplementationOnce(
      () => new Promise<TemplateDetail>((resolve) => {
        resolveTemplate = resolve;
      }),
    );
    render(<TemplateAuthoring client={client} />);
    const originalSource = (screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value;
    const option = await screen.findByRole('option', {name: /1\.0\.0/});
    const load = screen.getByLabelText('Load an existing template');
    fireEvent.change(load, {target: {value: option.getAttribute('value')}});
    fireEvent.change(screen.getByLabelText('Format'), {target: {value: 'json'}});
    resolveTemplate?.({
      templateId: 't', version: '1.0.0', scope: 'bucket', label: 'T', manifest: {schema: 1, kind: 'tree', id: 't', version: '1.0.0'},
    });
    await waitFor(() => expect(load).not.toBeDisabled());
    expect((screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value).toBe(originalSource);
    expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('json');
  });

  it('confirms and publishes', async () => {
    const onPublished = vi.fn();
    render(<TemplateAuthoring client={client} onPublished={onPublished} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
    const dialog = screen.getByRole('dialog', {name: 'Publish template'});
    fireEvent.click(within(dialog).getByRole('button', {name: 'Confirm publish'}));
    await screen.findByText(/Published/);
    expect(client.publishTemplateSource).toHaveBeenCalledWith({
      source: SOURCE,
      format: 'yaml',
      scope: 'bucket',
      bucket: 'default',
    });
    fireEvent.click(screen.getByRole('button', {name: 'Continue'}));
    expect(onPublished).toHaveBeenCalled();
  });

  it('omits Continue after publishing when no completion callback is provided', async () => {
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
    fireEvent.click(screen.getByRole('button', {name: 'Confirm publish'}));
    const publishStatus = await screen.findByRole('status', {name: 'Publish result'});
    expect(publishStatus.textContent).toContain('Published test-policy@1.0.0');
    expect(within(publishStatus).queryByRole('button', {name: 'Continue'})).toBeNull();
  });

  it('shows 403 guidance and returns focus to Publish', async () => {
    client.publishTemplateSource.mockRejectedValueOnce(
      new TemplateAuthoringHttpError(403, {error: 'forbidden'}, 'forbidden'),
    );
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
    fireEvent.click(screen.getByRole('button', {name: 'Confirm publish'}));
    expect(await screen.findByText(/owner grant|service token/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Cancel'}));
    expect(screen.getByRole('button', {name: 'Publish'})).toBe(document.activeElement);
  });

  it('shows 403 guidance and focus returns to the trigger', async () => {
    client.publishTemplateSource.mockRejectedValueOnce(new TemplateAuthoringHttpError(403, {error: 'forbidden'}, 'forbidden'));
    // publish, assert the guidance, assert focus is on the Publish button —
    // via the Escape path so the not-busy cancel behavior is covered too.
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
    fireEvent.click(screen.getByRole('button', {name: 'Confirm publish'}));
    expect(await screen.findByText(/owner grant|service token/i)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog', {name: 'Publish template'}), {key: 'Escape'});
    expect(screen.queryByRole('dialog', {name: 'Publish template'})).toBeNull();
    expect(screen.getByRole('button', {name: 'Publish'})).toBe(document.activeElement);
  });

  it('shows distinct 409 guidance', async () => {
    client.publishTemplateSource.mockRejectedValueOnce(
      new TemplateAuthoringHttpError(409, {error: 'exists', code: 'TemplateVersionExists'}),
    );
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
    fireEvent.click(screen.getByRole('button', {name: 'Confirm publish'}));
    expect(await screen.findByText(/new version/i)).toBeTruthy();
  });

  it('does not overwrite newer source edits when an existing template finishes loading', async () => {
    let resolveTemplate: ((detail: TemplateDetail) => void) | undefined;
    client.listTemplates.mockResolvedValueOnce([summary()]);
    client.getTemplate.mockImplementationOnce(
      () => new Promise<TemplateDetail>((resolve) => {
        resolveTemplate = resolve;
      }),
    );
    render(<TemplateAuthoring client={client} />);
    const option = await screen.findByRole('option', {name: /1\.0\.0/});
    const load = screen.getByLabelText('Load an existing template');
    fireEvent.change(load, {target: {value: option.getAttribute('value')}});
    expect(client.getTemplate).toHaveBeenCalledWith('t', '1.0.0');
    const source = screen.getByLabelText('Manifest source') as HTMLTextAreaElement;
    fireEvent.change(source, {target: {value: 'newer author edits'}});
    resolveTemplate?.({
      templateId: 't', version: '1.0.0', scope: 'bucket', label: 'T', manifest: {schema: 1, kind: 'tree', id: 't', version: '1.0.0'},
    });
    await waitFor(() => expect(load).not.toBeDisabled());
    expect(source.value).toBe('newer author edits');
    expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('yaml');
  });

  it('keeps validation pending when an overlapping template load completes', async () => {
    let resolveValidation: ((result: TemplateValidationResult) => void) | undefined;
    let resolveTemplate: ((detail: TemplateDetail) => void) | undefined;
    client.validateTemplateSource.mockImplementationOnce(
      () => new Promise<TemplateValidationResult>((resolve) => {
        resolveValidation = resolve;
      }),
    );
    client.listTemplates.mockResolvedValueOnce([summary()]);
    client.getTemplate.mockImplementationOnce(
      () => new Promise<TemplateDetail>((resolve) => {
        resolveTemplate = resolve;
      }),
    );
    render(<TemplateAuthoring client={client} />);
    const option = await screen.findByRole('option', {name: /1\.0\.0/});
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    const load = screen.getByLabelText('Load an existing template');
    fireEvent.change(load, {target: {value: option.getAttribute('value')}});
    expect(client.getTemplate).toHaveBeenCalledWith('t', '1.0.0');
    resolveTemplate?.({
      templateId: 't', version: '1.0.0', scope: 'bucket', label: 'T', manifest: {schema: 1, kind: 'tree', id: 't', version: '1.0.0'},
    });
    await waitFor(() => expect(screen.getByLabelText('Load an existing template')).not.toBeDisabled());
    expect(screen.getByRole('button', {name: 'Validate'})).toBeDisabled();
    resolveValidation?.({
      valid: true,
      manifest: {schema: 1, id: 'test-policy', version: '1.0.0', label: 'Test policy'},
      manifestHash: 'abc123',
    });
    await waitFor(() => expect(screen.getByRole('button', {name: 'Validate'})).not.toBeDisabled());
  });

  it('requires a selected bucket before opening a bucket-scoped publish', async () => {
    client.listBuckets.mockResolvedValueOnce([]);
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
    expect(screen.getByText(/select a bucket before publishing/i)).toBeTruthy();
  });

  it.each([
    {scope: 'bucket' as const, copy: 'bucket template'},
    {scope: 'deployment' as const, copy: 'deployment-wide template'},
  ])('uses $scope scope for confirmation copy and warns about immutability', async ({scope, copy}) => {
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Scope'), {target: {value: scope}});
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
    const dialog = screen.getByRole('dialog', {name: 'Publish template'});
    expect(within(dialog).getByText(new RegExp(copy))).toBeTruthy();
    expect(within(dialog).getByText('Published versions are immutable.')).toBeTruthy();
  });

  it('announces successful validation and publication politely with scope and hash', async () => {
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    const validationStatus = await screen.findByRole('status', {name: 'Validation result'});
    expect(validationStatus.getAttribute('aria-live')).toBe('polite');
    fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
    fireEvent.click(screen.getByRole('button', {name: 'Confirm publish'}));
    const publishStatus = await screen.findByRole('status', {name: 'Publish result'});
    expect(publishStatus.getAttribute('aria-live')).toBe('polite');
    expect(publishStatus.textContent).toContain('Published test-policy@1.0.0');
    expect(publishStatus.textContent).toContain('Scope: bucket');
    expect(publishStatus.textContent).toContain('Manifest hash: abc123');
  });

  it('traps Tab and Shift+Tab on the dialog container while publishing', async () => {
    let resolvePublish: ((record: PublishedTemplate) => void) | undefined;
    client.publishTemplateSource.mockImplementationOnce(
      () => new Promise<PublishedTemplate>((resolve) => {
        resolvePublish = resolve;
      }),
    );
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');
    fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
    fireEvent.click(screen.getByRole('button', {name: 'Confirm publish'}));
    const dialog = screen.getByRole('dialog', {name: 'Publish template'});
    await waitFor(() => expect(dialog).toBe(document.activeElement));
    expect(fireEvent.keyDown(dialog, {key: 'Tab'})).toBe(false);
    expect(dialog).toBe(document.activeElement);
    expect(fireEvent.keyDown(dialog, {key: 'Tab', shiftKey: true})).toBe(false);
    expect(dialog).toBe(document.activeElement);
    resolvePublish?.({
      templateId: 'test-policy', version: '1.0.0', scope: 'bucket', bucket: 'default',
      status: 'published', label: 'Test policy', manifestHash: 'abc123', schemaVersion: 1,
    });
    await screen.findByText(/Published test-policy@1\.0\.0/);
  });

  it('shows source limits, editor guidance, and a page heading', async () => {
    render(<TemplateAuthoring client={client} />);
    expect(screen.getByRole('heading', {name: 'Template authoring'})).toBeTruthy();
    expect(screen.getByText(/Validate and publish an immutable template version/i)).toBeTruthy();
    expect(screen.getByText(/change its id and version before publishing/i)).toBeTruthy();
    const source = screen.getByLabelText('Manifest source');
    expect(source.getAttribute('autocapitalize')).toBe('off');
    expect(screen.getByText(/^\d+ characters/)).toBeTruthy();
    expect(screen.getByText(/256 KiB/)).toBeTruthy();
    fireEvent.change(source, {target: {value: SOURCE}});
    expect(screen.getByText(new RegExp(`^${SOURCE.length} characters`))).toBeTruthy();
  });

  it('passes the selected format and source to the editor', async () => {
    render(<TemplateAuthoring client={client} />);
    const source = screen.getByLabelText('Manifest source');
    expect(source.getAttribute('data-format')).toBe('yaml');
    fireEvent.change(source, {target: {value: SOURCE}});
    fireEvent.change(screen.getByLabelText('Format'), {target: {value: 'json'}});
    expect(screen.getByLabelText('Manifest source').getAttribute('data-format')).toBe('json');
  });

  it('shows the advisory schema note and the large-source cutoff note', () => {
    render(<TemplateAuthoring client={client} />);
    const source = screen.getByLabelText('Manifest source');
    expect(screen.getByText(/Inline suggestions and checks are advisory/i)).toBeTruthy();
    expect(source.getAttribute('data-assist')).toBe('true');
    fireEvent.change(source, {
      target: {value: 'x'.repeat(128 * 1024 + 1)},
    });
    expect(screen.getByText(/Inline suggestions are off for large sources/i)).toBeTruthy();
    expect(source.getAttribute('data-assist')).toBe('false');
  });

  it('disables conversion until the source validates', async () => {
    render(<TemplateAuthoring client={client} />);
    const convert = screen.getByRole('button', {name: 'Convert to JSON'});
    expect(convert).toBeDisabled();
  });

  it('converts a validated manifest to JSON and back, re-validating each time', async () => {
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');

    fireEvent.click(screen.getByRole('button', {name: 'Convert to JSON'}));
    await waitFor(() =>
      expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('json'),
    );
    const source = screen.getByLabelText('Manifest source') as HTMLTextAreaElement;
    expect(source.value).toContain('"schema": 1');
    expect(client.validateTemplateSource).toHaveBeenLastCalledWith({
      source: expect.stringContaining('"schema": 1'),
      format: 'json',
    });
    await waitFor(() =>
      expect(screen.getByRole('button', {name: 'Publish'})).not.toBeDisabled(),
    );

    fireEvent.click(screen.getByRole('button', {name: 'Convert to YAML'}));
    await waitFor(() =>
      expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('yaml'),
    );
    expect(source.value).toContain('schema: 1');
    expect(client.validateTemplateSource).toHaveBeenLastCalledWith({
      source: expect.stringContaining('schema: 1'),
      format: 'yaml',
    });
  });

  it('keeps Publish disabled when a conversion\'s re-validation fails', async () => {
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');

    // Queue the failure for the conversion's re-validation, after the initial
    // validation has consumed the default successful mock.
    client.validateTemplateSource.mockResolvedValueOnce({
      valid: false,
      errors: [{path: '$.id', message: 'id is required'}],
    });
    fireEvent.click(screen.getByRole('button', {name: 'Convert to JSON'}));
    expect(await screen.findByText(/not valid yet/i)).toBeTruthy();
    expect(screen.getByText('$.id')).toBeTruthy();
    expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
  });

  it('drops a conversion re-validation that resolves after the source changes', async () => {
    let resolveValidation: ((result: TemplateValidationResult) => void) | undefined;
    render(<TemplateAuthoring client={client} />);
    fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
    fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
    await screen.findByText('test-policy');

    client.validateTemplateSource.mockImplementationOnce(
      () => new Promise<TemplateValidationResult>((resolve) => {
        resolveValidation = resolve;
      }),
    );
    fireEvent.click(screen.getByRole('button', {name: 'Convert to JSON'}));
    const source = screen.getByLabelText('Manifest source') as HTMLTextAreaElement;
    fireEvent.change(source, {target: {value: 'newer author edits'}});
    resolveValidation?.({
      valid: true,
      manifest: {schema: 1, id: 'stale', version: '1.0.0', label: 'Stale'},
      manifestHash: 'stale-hash',
    });
    await waitFor(() =>
      expect(screen.getByRole('button', {name: 'Validate'})).not.toBeDisabled(),
    );
    expect(source.value).toBe('newer author edits');
    expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
    expect(screen.queryByText('stale')).toBeNull();
  });
});
