import { describe, expect, it } from 'vitest';
import { ApiError } from './client';
import {
  blockCountLabel,
  describeTemplateError,
  groupTemplateBlocks,
  templateBlockSummary,
  templateCreateBody,
  templateLabel,
  templateScopeLabel,
} from './templates';
import type { TemplateDetail, TemplateSummary } from './types';

const TEMPLATE_ID = 'legal-nda';
const VERSION = '2026.1';

const SUMMARY: TemplateSummary = {
  id: TEMPLATE_ID,
  version: VERSION,
  scope: 'bucket',
  label: { en: 'Mutual NDA', ar: 'اتفاقية سرية' },
  requiredCount: 3,
  optionalCount: 2,
};

const DETAIL: TemplateDetail = {
  templateId: TEMPLATE_ID,
  version: VERSION,
  scope: 'bucket',
  label: { en: 'Mutual NDA' },
  manifest: {
    schema: 1,
    id: TEMPLATE_ID,
    version: VERSION,
    defaultLocale: 'en',
    label: { en: 'Mutual NDA' },
    instructions: 'Fill in every section before submitting.',
    approval: { mode: 'single', role: 'reviewer' },
    blocks: [
      {
        key: 'parties',
        type: 'paragraph',
        label: { en: 'Parties', ar: 'الأطراف' },
        required: true,
        instructions: { en: 'Name both parties.' },
      },
      {
        key: 'governing-law',
        type: 'paragraph',
        label: { en: 'Governing law' },
        required: false,
      },
    ],
    checks: [],
  },
};

describe('template presentation helpers', () => {
  it('locates a gallery card label', () => {
    expect(templateLabel(SUMMARY, 'ar')).toBe('اتفاقية سرية');
    expect(templateLabel({ label: { en: 'Mutual NDA' } }, 'ar')).toBe('Mutual NDA');
  });

  it('labels both template scopes', () => {
    expect(templateScopeLabel('bucket')).toBe('Bucket template');
    expect(templateScopeLabel('deployment')).toBe('Deployment template');
  });

  it('pluralizes one block and several blocks', () => {
    expect(blockCountLabel(0)).toBe('0 blocks');
    expect(blockCountLabel(1)).toBe('1 block');
    expect(blockCountLabel(4)).toBe('4 blocks');
  });

  it('summarizes required and optional counts', () => {
    expect(templateBlockSummary(3, 2)).toBe('3 required · 2 optional');
    expect(templateBlockSummary(1, 0)).toBe('1 required · 0 optional');
  });

  it('splits a manifest into localized required and optional preview blocks', () => {
    const groups = groupTemplateBlocks(DETAIL.manifest, 'ar');

    expect(groups.required).toEqual([
      {
        key: 'parties',
        type: 'paragraph',
        label: 'الأطراف',
        instructions: 'Name both parties.',
        required: true,
      },
    ]);
    expect(groups.optional).toEqual([
      {
        key: 'governing-law',
        type: 'paragraph',
        label: 'Governing law',
        instructions: null,
        required: false,
      },
    ]);
  });
});

describe('templateCreateBody', () => {
  it('trims text and drops blank optional fields', () => {
    expect(
      templateCreateBody({
        bucket: 'default',
        title: '  Mutual NDA ',
        key: ' ',
        templateId: ' legal-nda ',
        templateVersion: ' 2026.1 ',
        locale: '',
      }),
    ).toEqual({
      title: 'Mutual NDA',
      templateId: 'legal-nda',
      templateVersion: '2026.1',
    });
  });
});

describe('template error mapping', () => {
  it('passes 403 through as an ApiError and explains access', () => {
    const error = new ApiError(403, { error: 'Insufficient permissions' });

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(403);
    expect(describeTemplateError(error)).toBe(
      'You do not have access to this template. Ask a bucket owner for permission.',
    );
  });

  it('passes 404 through as an ApiError and explains a missing template', () => {
    const error = new ApiError(404, {
      error: 'Template not found',
      code: 'TemplateNotFound',
    });

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(404);
    expect(describeTemplateError(error)).toBe(
      'Template not found. It may have been unpublished or belong to another bucket.',
    );
  });

  it('passes 422 through as an ApiError and includes the server detail', () => {
    const error = new ApiError(
      422,
      { error: 'locale must be a language tag' },
      'locale must be a language tag',
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(422);
    expect(describeTemplateError(error)).toBe(
      'The template request was rejected: locale must be a language tag',
    );
  });

  it('explains an unreachable server and otherwise falls back to the message', () => {
    expect(
      describeTemplateError(
        new ApiError(0, undefined, 'Could not reach the API: boom'),
      ),
    ).toBe('Could not reach the API: boom');
    expect(describeTemplateError(new Error('unexpected'))).toBe('unexpected');
    expect(describeTemplateError('nope')).toBe('Something went wrong.');
  });
});
