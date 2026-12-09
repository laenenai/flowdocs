// @vitest-environment jsdom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {cleanup, fireEvent, render, screen, waitFor, within} from '@testing-library/react';

import {TemplateAuthoring} from './TemplateAuthoring.js';
import {TemplateAuthoringHttpError} from './errors.js';
import type {TemplateAuthoringClient, TemplateSummary, TemplateValidationResult} from './types.js';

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
    manifest: {schema: 1, id: 'test-policy', version: '1.0.0', label: 'Test policy'},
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
    manifest: {schema: 1, id: 'test-policy', version: '1.0.0', label: 'Test policy'},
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
    expect(screen.getByText(/1\.0\.0/)).toBeTruthy();
    expect(screen.getByText('abc123')).toBeTruthy();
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

  it('loads an existing template as JSON', async () => {
    client.listTemplates.mockResolvedValueOnce([summary()]);
    client.getTemplate.mockResolvedValueOnce({templateId: 't', version: '1.0.0', scope: 'bucket', label: 'T', manifest: {schema: 2}});
    render(<TemplateAuthoring client={client} />);
    const option = await screen.findByRole('option', {name: /1\.0\.0/});
    fireEvent.change(screen.getByLabelText('Load an existing template'), {
      target: {value: option.getAttribute('value')},
    });
    await waitFor(() => expect((screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value).toContain('"schema": 2'));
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
});
