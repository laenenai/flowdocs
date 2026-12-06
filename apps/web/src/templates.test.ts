// @vitest-environment node
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  ApiError,
  createDocumentFromTemplate,
  getTemplate,
  listTemplates,
  setApiAccessToken,
  type DocumentSummary,
} from './api';
import {
  blockCountLabel,
  describeTemplateError,
  groupTemplateBlocks,
  localizedText,
  templateBlockSummary,
  templateCreateBody,
  templateLabel,
  templateScopeLabel,
  type TemplateDetail,
  type TemplateSummary,
} from './templates';

const fetchMock = vi.fn<typeof fetch>();

const TEMPLATE_ID = 'legal-nda';
const VERSION = '2026.1';

const SUMMARY: TemplateSummary = {
  id: TEMPLATE_ID,
  version: VERSION,
  scope: 'bucket',
  label: {en: 'Mutual NDA', ar: 'اتفاقية سرية'},
  requiredCount: 3,
  optionalCount: 2,
};

const DOCUMENT: DocumentSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  bucket: 'default',
  key: 'legal/mutual-nda',
  address: 'default/legal/mutual-nda',
  title: 'Mutual NDA',
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const DETAIL: TemplateDetail = {
  templateId: TEMPLATE_ID,
  version: VERSION,
  scope: 'bucket',
  label: {en: 'Mutual NDA'},
  manifest: {
    schema: 1,
    id: TEMPLATE_ID,
    version: VERSION,
    defaultLocale: 'en',
    label: {en: 'Mutual NDA'},
    instructions: 'Fill in every section before submitting.',
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {
        key: 'parties',
        type: 'paragraph',
        label: {en: 'Parties', ar: 'الأطراف'},
        required: true,
        instructions: {en: 'Name both parties.'},
      },
      {
        key: 'governing-law',
        type: 'paragraph',
        label: {en: 'Governing law'},
        required: false,
      },
    ],
    checks: [],
  },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'Content-Type': 'application/json'},
  });
}

function lastFetchCall(): {url: string; init: RequestInit} {
  const call = fetchMock.mock.calls.at(-1);
  if (call === undefined) {
    throw new Error('Expected fetch to have been called.');
  }
  return {url: String(call[0]), init: call[1] ?? {}};
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  setApiAccessToken(null);
});

afterEach(() => {
  setApiAccessToken(null);
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe('listTemplates', () => {
  it('GETs /api/templates and unwraps the summaries', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({templates: [SUMMARY]}));
    await expect(listTemplates()).resolves.toEqual([SUMMARY]);

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/templates');
    expect(init.method ?? 'GET').toBe('GET');
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
  });

  it('sends the bearer token without adding a JSON content type', async () => {
    setApiAccessToken('gallery-token');
    fetchMock.mockResolvedValueOnce(jsonResponse({templates: []}));

    await listTemplates();

    const headers = new Headers(lastFetchCall().init.headers);
    expect(headers.get('Authorization')).toBe('Bearer gallery-token');
    expect(headers.has('Content-Type')).toBe(false);
  });
});

describe('getTemplate', () => {
  it('GETs the exact version URL and returns the detail', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(DETAIL));

    await expect(getTemplate(TEMPLATE_ID, VERSION)).resolves.toEqual(DETAIL);

    expect(lastFetchCall().url).toBe(
      `/api/templates/${TEMPLATE_ID}/versions/${VERSION}`,
    );
  });

  it('encodes ids and versions in the path', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(DETAIL));

    await getTemplate('legal/nda', '2026/1');

    expect(lastFetchCall().url).toBe(
      '/api/templates/legal%2Fnda/versions/2026%2F1',
    );
  });
});

describe('createDocumentFromTemplate', () => {
  it('POSTs the pinned version and full optional fields to /api/documents', async () => {
    setApiAccessToken('create-token');
    fetchMock.mockResolvedValueOnce(jsonResponse(DOCUMENT, 201));

    const created = await createDocumentFromTemplate({
      title: '  Mutual NDA  ',
      key: ' legal/mutual-nda ',
      templateId: TEMPLATE_ID,
      templateVersion: VERSION,
      locale: 'ar',
    });

    expect(created).toEqual(DOCUMENT);

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents');
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer create-token');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({
      title: 'Mutual NDA',
      key: 'legal/mutual-nda',
      templateId: TEMPLATE_ID,
      templateVersion: VERSION,
      locale: 'ar',
    });
  });

  it('omits blank optional fields but always pins the version', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(DOCUMENT, 201));

    await createDocumentFromTemplate({
      title: 'Mutual NDA',
      key: '   ',
      templateId: TEMPLATE_ID,
      templateVersion: VERSION,
      locale: '',
    });

    expect(JSON.parse(String(lastFetchCall().init.body))).toEqual({
      title: 'Mutual NDA',
      templateId: TEMPLATE_ID,
      templateVersion: VERSION,
    });
  });
});

describe('template error mapping', () => {
  it('passes 403 through as an ApiError and explains access', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({error: 'Insufficient permissions'}, 403),
    );

    const error = await listTemplates().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    expect(describeTemplateError(error)).toBe(
      'You do not have access to this template. Ask a bucket owner for permission.',
    );
  });

  it('passes 404 through as an ApiError and explains a missing template', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({error: 'Template not found', code: 'TemplateNotFound'}, 404),
    );

    const error = await getTemplate(TEMPLATE_ID, VERSION).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(404);
    expect(describeTemplateError(error)).toBe(
      'Template not found. It may have been unpublished or belong to another bucket.',
    );
  });

  it('passes 422 through as an ApiError and includes the server detail', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({error: 'locale must be a language tag'}, 422),
    );

    const error = await createDocumentFromTemplate({
      title: 'Mutual NDA',
      templateId: TEMPLATE_ID,
      templateVersion: VERSION,
      locale: 'not a tag',
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(422);
    expect(describeTemplateError(error)).toBe(
      'The template request was rejected: locale must be a language tag',
    );
  });

  it('explains an unreachable server and otherwise falls back to the message', () => {
    expect(
      describeTemplateError(new ApiError(0, 'Could not reach the API: boom')),
    ).toBe('Could not reach the API: boom');
    expect(describeTemplateError(new Error('unexpected'))).toBe('unexpected');
    expect(describeTemplateError('nope')).toBe('Something went wrong.');
  });
});

describe('localizedText', () => {
  it('prefers the requested locale, then English, then the first value', () => {
    expect(localizedText({en: 'Mutual NDA', ar: 'اتفاقية'}, 'ar')).toBe(
      'اتفاقية',
    );
    expect(localizedText({ar: 'اتفاقية'}, 'ar')).toBe('اتفاقية');
    expect(localizedText({ar: 'اتفاقية'}, 'fr')).toBe('اتفاقية');
    expect(localizedText('Plain label', 'ar')).toBe('Plain label');
  });

  it('ignores blank values and missing input', () => {
    expect(localizedText({en: '  ', ar: 'اتفاقية'}, 'en')).toBe('اتفاقية');
    expect(localizedText(undefined)).toBe('');
    expect(localizedText({})).toBe('');
  });
});

describe('template presentation helpers', () => {
  it('locates a gallery card label', () => {
    expect(templateLabel(SUMMARY, 'ar')).toBe('اتفاقية سرية');
    expect(templateLabel({label: {en: 'Mutual NDA'}}, 'ar')).toBe('Mutual NDA');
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
