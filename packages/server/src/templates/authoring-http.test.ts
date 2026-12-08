import type {Request} from 'express';
import {describe, expect, it} from 'vitest';
import {
  TEMPLATE_SOURCE_MAX_BYTES,
  parseTemplateSource,
  readSourceRequest,
  templateSourceError,
} from './authoring-http.js';
import {TemplateValidationError} from './types.js';

const req = (body: unknown) => ({body}) as Request;

function jsonManifest() {
  return {
    schema: 1,
    id: 'test-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Test policy',
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {key: 'purpose', type: 'paragraph', label: 'Purpose', required: true, instructions: 'Say why.'},
    ],
    checks: [],
  };
}

describe('readSourceRequest', () => {
  it('accepts yaml and json with a source', () => {
    expect(readSourceRequest(req({source: 'schema: 1', format: 'yaml'}))).toEqual({
      source: 'schema: 1',
      format: 'yaml',
    });
  });

  it('rejects a missing source, a non-string source, and an unknown format', () => {
    expect(() => readSourceRequest(req({format: 'yaml'}))).toThrow(/source is required/i);
    expect(() => readSourceRequest(req({source: 1, format: 'yaml'}))).toThrow(/source is required/i);
    expect(() => readSourceRequest(req({source: 'x', format: 'toml'}))).toThrow(/format/i);
  });

  it('rejects a source over the byte limit before parsing', () => {
    const source = 'x'.repeat(TEMPLATE_SOURCE_MAX_BYTES + 1);
    expect(() => readSourceRequest(req({source, format: 'yaml'}))).toThrow(/256 KiB/);
  });
});

describe('parseTemplateSource', () => {
  it('normalizes a JSON document manifest', () => {
    const manifest = parseTemplateSource(JSON.stringify(jsonManifest()), 'json');
    expect(manifest.schema).toBe(1);
    expect(manifest.id).toBe('test-policy');
  });

  it('returns a path for a YAML parse error', () => {
    expect(() => parseTemplateSource('blocks: [', 'yaml')).toThrow(TemplateValidationError);
  });
});

describe('templateSourceError', () => {
  it('returns the path and strips the leading path prefix from the message', () => {
    const error = new TemplateValidationError('$.schema', 'schema must be 1, 2, or 3');
    expect(templateSourceError(error)).toEqual({
      path: '$.schema',
      message: 'schema must be 1, 2, or 3',
    });
  });

  it('returns null for an unrelated error', () => {
    expect(templateSourceError(new Error('boom'))).toBeNull();
  });
});
