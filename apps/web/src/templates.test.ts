// @vitest-environment node
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  ApiError,
  acceptDocument,
  approveBlock,
  createDocumentFromTemplate,
  getRequirements,
  getTemplate,
  listTemplates,
  reopenDocument,
  restoreBlock,
  returnDocument,
  setApiAccessToken,
  setBlockLock,
  setCommentBlocking,
  submitDocument,
  type DocumentSummary,
} from './api';
import {
  approvalProgress,
  blockCountLabel,
  blockOpenHref,
  blockStatusLabel,
  canManageBlockingComments,
  canUnlock,
  checkStatusLabel,
  commentBlockingControl,
  describeReviewError,
  describeTemplateError,
  formatDigest,
  groupTemplateBlocks,
  hasAction,
  lockLabel,
  localizedText,
  markdownImportAvailability,
  policyReasonLabel,
  primaryAction,
  reasonRequired,
  requirementBlockInstructions,
  requirementBlockLabel,
  requirementStatusHint,
  requirementStatusLabel,
  reviewTimestampLabel,
  sectionBlockGroups,
  sectionStatusLabel,
  submissionProgress,
  templateBlockSummary,
  templateCreateBody,
  templateLabel,
  templateScopeLabel,
  visibleDocumentActions,
  type RequirementsProjection,
  type RequirementBlock,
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

const DOC_ID = 'doc-1';

const PROJECTION: RequirementsProjection = {
  status: 'submitted',
  manifestDigest: 'a'.repeat(64),
  template: {
    id: TEMPLATE_ID,
    version: VERSION,
    label: {en: 'Mutual NDA'},
  },
  summary: {
    requiredTotal: 2,
    requiredMet: 2,
    requiredApproved: 1,
    blockingComments: 1,
    submissionMet: true,
  },
  blocks: [
    {
      blockId: 'block-1',
      key: 'parties',
      label: {en: 'Parties', ar: 'الأطراف'},
      blockType: 'paragraph',
      required: true,
      present: true,
      status: 'approved',
      instructions: {en: 'Name both parties.'},
      digest: 'b'.repeat(64),
      stale: false,
      tracked: true,
      submissionMet: true,
      latestSignoff: {
        blockId: 'block-1',
        decision: 'approved',
        reason: null,
        reviewerName: 'Rae',
        createdAt: '2026-12-06T10:00:00.000Z',
      },
      allowedActions: ['open', 'approve', 'request_changes'],
      sectionKey: 'finance',
      readonly: false,
      locked: false,
      canUnlock: false,
      lastLockEvent: null,
      changedSinceAcceptance: false,
    },
    {
      blockId: 'block-2',
      key: 'governing-law',
      label: {en: 'Governing law'},
      blockType: 'paragraph',
      required: true,
      present: true,
      status: 'stale',
      instructions: null,
      digest: 'c'.repeat(64),
      stale: true,
      tracked: true,
      submissionMet: true,
      latestSignoff: null,
      allowedActions: ['open', 'approve', 'request_changes'],
      sectionKey: 'legal',
      readonly: false,
      locked: false,
      canUnlock: false,
      lastLockEvent: null,
      changedSinceAcceptance: false,
    },
  ],
  checks: [
    {
      id: 'check-1',
      kind: 'block_filled',
      blockId: 'block-1',
      status: 'pass',
      message: 'Parties is filled.',
      severity: 'blocking',
    },
  ],
  comments: [
    {
      threadId: 'thread-1',
      blockId: 'block-1',
      blocking: true,
      resolved: false,
      quote: 'Name both parties.',
      canManageBlocking: true,
    },
  ],
  sections: [
    {
      key: 'finance',
      label: {en: 'Finance'},
      instructions: {en: 'Budget, assumptions, and financial risks.'},
      ordinal: 1,
      status: 'in_review',
      capabilities: {read: true, comment: true, write: true, review: false},
      canUnlock: true,
      requiredTotal: 1,
      requiredMet: 1,
    },
    {
      key: 'legal',
      label: {en: 'Legal'},
      instructions: null,
      ordinal: 2,
      status: 'draft',
      capabilities: {read: true, comment: true, write: false, review: false},
      canUnlock: false,
      requiredTotal: 1,
      requiredMet: 0,
    },
  ],
  workflow: {id: 'flowdoc/single-review', version: 1, state: 'submitted'},
  digestVersion: 2,
  reasons: [
    {
      code: 'AuthorSelfReview',
      message: 'Authors cannot review their own document.',
      target: 'document',
      remediation: 'Ask another reviewer.',
    },
  ],
  latestSignoff: {
    blockId: 'block-1',
    decision: 'approved',
    reason: null,
    reviewerName: 'Rae',
    createdAt: '2026-12-06T10:00:00.000Z',
  },
  latestStatusEvent: {
    event: 'accept',
    reason: 'Looks good.',
    actorName: 'Rae',
    createdAt: '2026-12-06T10:00:00.000Z',
  },
  allowedActions: ['accept', 'return', 'mark_blocking'],
  canManageBlockingComments: true,
};

const LOCKED_BLOCK: RequirementBlock = {
  ...PROJECTION.blocks[1]!,
  blockId: 'block-3',
  key: 'standard_clause',
  label: {en: 'Standard clause'},
  sectionKey: 'finance',
  readonly: true,
  locked: true,
  canUnlock: false,
  status: 'draft',
  stale: false,
  latestSignoff: null,
  allowedActions: ['open'],
};

const SECTIONED_PROJECTION: RequirementsProjection = {
  ...PROJECTION,
  blocks: [
    {
      ...PROJECTION.blocks[0]!,
      sectionKey: 'finance',
    },
    LOCKED_BLOCK,
    {
      ...PROJECTION.blocks[1]!,
      sectionKey: 'legal',
    },
  ],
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
  // The sandbox .env may set VITE_API_URL; assertions are about the API path.
  const url = String(call[0]).replace(/^https?:\/\/[^/]+/, '');
  return {url, init: call[1] ?? {}};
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

  it('scopes the gallery request to the selected bucket', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({templates: [SUMMARY]}));

    await listTemplates('legal/team');

    expect(lastFetchCall().url).toBe('/api/templates?bucket=legal%2Fteam');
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
      bucket: 'default',
      title: '  Mutual NDA  ',
      key: ' legal/mutual-nda ',
      templateId: TEMPLATE_ID,
      templateVersion: VERSION,
      locale: 'ar',
    });

    expect(created).toEqual(DOCUMENT);

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/buckets/default/documents');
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
      bucket: 'default',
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
      bucket: 'default',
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

describe('requirements API', () => {
  it('GETs the exact requirements URL with the bearer token', async () => {
    setApiAccessToken('review-token');
    fetchMock.mockResolvedValueOnce(jsonResponse(PROJECTION));

    await expect(getRequirements('doc/1')).resolves.toEqual(PROJECTION);

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc%2F1/requirements');
    expect(init.method ?? 'GET').toBe('GET');
    expect(new Headers(init.headers).get('Authorization')).toBe(
      'Bearer review-token',
    );
  });

  it('POSTs a block approval with decision, digest and optional reason', async () => {
    setApiAccessToken('review-token');
    fetchMock.mockResolvedValueOnce(jsonResponse({id: 'signoff-1'}));

    await approveBlock(
      DOC_ID,
      'block/1',
      'digest-1',
      'changes_requested',
      '  Needs a date.  ',
    );

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc-1/blocks/block%2F1/approval');
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer review-token');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({
      decision: 'changes_requested',
      expectedDigest: 'digest-1',
      reason: 'Needs a date.',
    });
  });

  it('omits a blank block-approval reason', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({id: 'signoff-1'}));

    await approveBlock(DOC_ID, 'block-1', 'digest-1', 'approved', '   ');

    expect(JSON.parse(String(lastFetchCall().init.body))).toEqual({
      decision: 'approved',
      expectedDigest: 'digest-1',
    });
  });

  it('submits the expected manifest digest only', async () => {
    setApiAccessToken('author-token');
    fetchMock.mockResolvedValueOnce(jsonResponse({id: 'event-1'}));

    await submitDocument(DOC_ID, 'manifest-1');

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc-1/submit');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Authorization')).toBe(
      'Bearer author-token',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      expectedManifestDigest: 'manifest-1',
    });
  });

  it('accepts a document with an optional reason', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({id: 'event-1'}));

    await acceptDocument(DOC_ID, 'manifest-1', '  Looks good.  ');

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc-1/accept');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Content-Type')).toBe(
      'application/json',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      expectedManifestDigest: 'manifest-1',
      reason: 'Looks good.',
    });
  });

  it('omits a blank accept reason', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({id: 'event-1'}));

    await acceptDocument(DOC_ID, 'manifest-1');

    expect(JSON.parse(String(lastFetchCall().init.body))).toEqual({
      expectedManifestDigest: 'manifest-1',
    });
  });

  it('returns a document with the required reason', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({id: 'event-1'}));

    await returnDocument(DOC_ID, 'manifest-1', '  Fix section 2.  ');

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc-1/return');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Content-Type')).toBe(
      'application/json',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      expectedManifestDigest: 'manifest-1',
      reason: 'Fix section 2.',
    });
  });

  it('reopens a document with the required reason and no digest', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({id: 'event-1'}));

    await reopenDocument(DOC_ID, '  New evidence arrived.  ');

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc-1/reopen');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Content-Type')).toBe(
      'application/json',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      reason: 'New evidence arrived.',
    });
  });

  it('marks a comment blocking at the exact thread URL', async () => {
    setApiAccessToken('review-token');
    fetchMock.mockResolvedValueOnce(
      jsonResponse({thread: {id: 'thread/1', blocking: true, resolved: false}}),
    );

    await setCommentBlocking(DOC_ID, 'thread/1', true, '  Blocker.  ');

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc-1/comments/thread%2F1/blocking');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Authorization')).toBe(
      'Bearer review-token',
    );
    expect(JSON.parse(String(init.body))).toEqual({
      blocking: true,
      reason: 'Blocker.',
    });
  });

  it('clears blocking without a blank reason field', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({thread: {id: 'thread-1', blocking: false, resolved: false}}),
    );

    await setCommentBlocking(DOC_ID, 'thread-1', false, ' ');

    expect(JSON.parse(String(lastFetchCall().init.body))).toEqual({
      blocking: false,
    });
  });

  it('POSTs a block restore at the original block id', async () => {
    setApiAccessToken('author-token');
    fetchMock.mockResolvedValueOnce(
      jsonResponse({blockId: 'block/1'}, 200),
    );

    await expect(restoreBlock(DOC_ID, 'block/1')).resolves.toEqual({
      blockId: 'block/1',
    });

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc-1/blocks/block%2F1/restore');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('Authorization')).toBe(
      'Bearer author-token',
    );
  });

  it('posts a lock with the exact body and errors on 409', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({blockId: 'b1', locked: false}),
    );

    await expect(
      setBlockLock('doc/1', 'b1', false, 'policy update'),
    ).resolves.toEqual({blockId: 'b1', locked: false});

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/documents/doc%2F1/blocks/b1/lock');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      locked: false,
      reason: 'policy update',
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({error: 'Block is not readonly', code: 'NotReadonly'}, 409),
    );
    const denied = await setBlockLock('doc-1', 'b1', true).catch(
      (cause: unknown) => cause,
    );
    expect(denied).toBeInstanceOf(ApiError);
    expect(denied).toMatchObject({status: 409});
  });

  it('omits a blank lock reason on re-lock', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({blockId: 'b1', locked: true}),
    );

    await setBlockLock('doc-1', 'b1', true, '   ');

    expect(JSON.parse(String(lastFetchCall().init.body))).toEqual({
      locked: true,
    });
  });

  it('preserves server 403/409/422 review messages', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({error: 'Authors cannot review their own document'}, 403),
    );
    const forbidden = await acceptDocument(DOC_ID, 'manifest-1').catch(
      (cause: unknown) => cause,
    );
    expect(forbidden).toBeInstanceOf(ApiError);
    expect((forbidden as ApiError).status).toBe(403);
    expect(describeReviewError(forbidden)).toContain(
      'Authors cannot review their own document',
    );

    fetchMock.mockResolvedValueOnce(
      jsonResponse({error: 'The document changed since it was loaded'}, 409),
    );
    const conflict = await submitDocument(DOC_ID, 'manifest-1').catch(
      (cause: unknown) => cause,
    );
    expect(conflict).toBeInstanceOf(ApiError);
    expect(conflict).toMatchObject({status: 409});
    expect(describeReviewError(conflict)).toContain(
      'The document changed since it was loaded',
    );
    expect(describeReviewError(conflict)).toContain(
      'This changed since it was approved',
    );

    fetchMock.mockResolvedValueOnce(
      jsonResponse({error: 'A reason is required'}, 422),
    );
    const invalid = await returnDocument(DOC_ID, 'manifest-1', '  ').catch(
      (cause: unknown) => cause,
    );
    expect(invalid).toBeInstanceOf(ApiError);
    expect(invalid).toMatchObject({status: 422});
    expect(describeReviewError(invalid)).toContain('A reason is required');
  });
});

describe('requirement presentation helpers', () => {
  it('labels every document status', () => {
    expect(requirementStatusLabel('draft')).toBe('Draft');
    expect(requirementStatusLabel('ready')).toBe('Ready to submit');
    expect(requirementStatusLabel('submitted')).toBe('Submitted for review');
    expect(requirementStatusLabel('accepted')).toBe('Accepted');
    expect(requirementStatusLabel('returned')).toBe('Returned for changes');
    expect(requirementStatusLabel('reopened')).toBe('Reopened');
    expect(requirementStatusHint('submitted')).toContain('reviewer');
  });

  it('says a stale block changed since it was approved', () => {
    expect(blockStatusLabel('approved')).toBe('Approved');
    expect(blockStatusLabel('changes_requested')).toBe('Changes requested');
    expect(blockStatusLabel('stale')).toBe('Changed since it was approved');
  });

  it('labels every check status', () => {
    expect(checkStatusLabel('pass')).toBe('Passed');
    expect(checkStatusLabel('fail')).toBe('Failed');
    expect(checkStatusLabel('skipped')).toBe('Not applicable');
    expect(checkStatusLabel('pending')).toBe('Pending');
    expect(checkStatusLabel('unknown')).toBe('Unknown');
  });

  it('computes submission and approval progress', () => {
    expect(
      submissionProgress({
        requiredMet: 2,
        requiredTotal: 4,
        submissionMet: false,
      }),
    ).toEqual({
      met: 2,
      total: 4,
      percent: 50,
      complete: false,
      label: '2 of 4 required blocks complete',
    });
    expect(
      submissionProgress({
        requiredMet: 0,
        requiredTotal: 0,
        submissionMet: true,
      }),
    ).toEqual({
      met: 0,
      total: 0,
      percent: 100,
      complete: true,
      label: 'No required blocks',
    });
    expect(approvalProgress({requiredApproved: 1, requiredTotal: 4})).toEqual({
      met: 1,
      total: 4,
      percent: 25,
      complete: false,
      label: '1 of 4 required blocks approved',
    });
  });

  it('exposes only the lifecycle actions the server offered', () => {
    expect(visibleDocumentActions(['mark_blocking', 'return', 'accept'])).toEqual(
      ['accept', 'return'],
    );
    expect(hasAction(PROJECTION.allowedActions, 'accept')).toBe(true);
    expect(hasAction(PROJECTION.allowedActions, 'submit')).toBe(false);
    expect(primaryAction(['mark_blocking', 'return', 'accept'])).toBe('accept');
    expect(primaryAction(['return'])).toBe('return');
    expect(primaryAction(['mark_blocking'])).toBeNull();
  });

  it('reads the explicit blocking-comment capability from the projection', () => {
    expect(canManageBlockingComments(PROJECTION)).toBe(true);
    expect(
      canManageBlockingComments({canManageBlockingComments: true}),
    ).toBe(true);
    expect(
      canManageBlockingComments({canManageBlockingComments: false}),
    ).toBe(false);
  });

  it('shows Mark blocking to an author-owner on an open comment', () => {
    expect(
      commentBlockingControl({
        canManageBlocking: true,
        blocking: false,
        resolved: false,
      }),
    ).toBe('mark');
  });

  it('shows Clear blocking after a comment was marked blocking', () => {
    expect(
      commentBlockingControl({
        canManageBlocking: true,
        blocking: true,
        resolved: false,
      }),
    ).toBe('clear');
  });

  it('hides blocking controls per comment and on resolved threads', () => {
    expect(
      commentBlockingControl({
        canManageBlocking: false,
        blocking: false,
        resolved: false,
      }),
    ).toBeNull();
    expect(
      commentBlockingControl({
        canManageBlocking: false,
        blocking: true,
        resolved: false,
      }),
    ).toBeNull();
    expect(
      commentBlockingControl({
        canManageBlocking: true,
        blocking: false,
        resolved: true,
      }),
    ).toBeNull();
    expect(
      commentBlockingControl({
        canManageBlocking: true,
        blocking: false,
        resolved: false,
      }),
    ).toBe('mark');
  });

  it('groups blocks under their sections and surfaces lock state', () => {
    const groups = sectionBlockGroups(SECTIONED_PROJECTION, 'en');

    expect(groups.map((group) => group.key)).toEqual(['finance', 'legal']);
    expect(groups[0]!.statusLabel).toBe('In review');
    expect(groups[0]!.instructions).toBe(
      'Budget, assumptions, and financial risks.',
    );
    expect(
      groups[0]!.blocks.find((block) => block.key === 'standard_clause'),
    ).toMatchObject({locked: true, canUnlock: false});
    expect(groups[1]!.statusLabel).toBe('Draft');
  });

  it('keeps ungrouped blocks visible for flat or unknown sections', () => {
    const groups = sectionBlockGroups(
      {sections: [], blocks: PROJECTION.blocks},
      'en',
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({key: '', blocks: PROJECTION.blocks});
  });

  it('requires a reason for review denials but not for unlock', () => {
    expect(reasonRequired('return')).toBe(true);
    expect(reasonRequired('reopen')).toBe(true);
    expect(reasonRequired('request_changes')).toBe(true);
    expect(reasonRequired('unlock')).toBe(false);
  });

  it('labels section statuses', () => {
    expect(sectionStatusLabel('draft')).toBe('Draft');
    expect(sectionStatusLabel('in_review')).toBe('In review');
    expect(sectionStatusLabel('approved')).toBe('Approved');
    expect(sectionStatusLabel('changes_requested')).toBe('Changes requested');
  });

  it('labels lock state only for protected blocks', () => {
    expect(lockLabel({readonly: true, locked: true})).toBe('Locked');
    expect(lockLabel({readonly: true, locked: false})).toBe('Unlocked');
    expect(lockLabel({readonly: false, locked: false})).toBeNull();
    expect(canUnlock({readonly: true, canUnlock: true})).toBe(true);
    expect(canUnlock({readonly: true, canUnlock: false})).toBe(false);
    expect(canUnlock({readonly: false, canUnlock: true})).toBe(false);
  });

  it('gates whole-document Markdown import on a flat document', () => {
    expect(markdownImportAvailability(undefined)).toEqual({
      allowed: true,
      reason: null,
    });
    expect(markdownImportAvailability({digestVersion: 1})).toEqual({
      allowed: true,
      reason: null,
    });
    const sectioned = markdownImportAvailability({digestVersion: 2});
    expect(sectioned.allowed).toBe(false);
    expect(sectioned.reason).toContain('sectioned documents');
  });

  it('labels ungrouped blocks outside sections instead of dropping them', () => {
    const groups = sectionBlockGroups(
      {
        sections: [
          {
            key: 'finance',
            label: {en: 'Finance'},
            instructions: null,
            ordinal: 0,
            status: 'draft',
            capabilities: {
              read: true,
              comment: true,
              write: false,
              review: false,
            },
            canUnlock: false,
            requiredTotal: 0,
            requiredMet: 0,
          },
        ],
        blocks: PROJECTION.blocks,
      },
      'en',
    );

    const outside = groups.find((group) => group.label === 'Outside sections');
    expect(outside).toBeDefined();
    expect(outside!.blocks).toEqual(
      expect.arrayContaining(
        PROJECTION.blocks.filter(
          (block) =>
            block.sectionKey !== 'finance' && block.sectionKey !== null,
        ),
      ),
    );
  });

  it('adds the remediation to a policy denial in place', () => {
    expect(
      policyReasonLabel({
        code: 'SectionReviewDenied',
        message: 'Only Finance reviewers can approve this block.',
        target: 'block',
        remediation: 'Ask a Finance reviewer or an owner.',
      }),
    ).toBe(
      'Only Finance reviewers can approve this block. — Ask a Finance reviewer or an owner.',
    );
    expect(
      policyReasonLabel({
        code: 'Denied',
        message: 'Action denied.',
        target: 'document',
      }),
    ).toBe('Action denied.');
  });

  it('formats digests and block links', () => {
    expect(formatDigest('abcdef0123456789')).toBe('abcdef0123…');
    expect(formatDigest('abc')).toBe('abc');
    expect(formatDigest('')).toBe('No digest');
    expect(formatDigest('abcdef0123456789', 4)).toBe('abcd…');
    expect(blockOpenHref('block/1')).toBe('#block-block%2F1');
  });

  it('formats reviewer timestamps for the panel', () => {
    expect(reviewTimestampLabel('2026-12-06T10:05:00.000Z')).toBe(
      '2026-12-06 10:05 UTC',
    );
    expect(reviewTimestampLabel('not-a-date')).toBe('');
  });

  it('localizes block labels and instructions with fallbacks', () => {
    expect(requirementBlockLabel(PROJECTION.blocks[0]!, 'ar')).toBe('الأطراف');
    expect(
      requirementBlockInstructions(PROJECTION.blocks[0]!, 'ar'),
    ).toBe('Name both parties.');
    expect(
      requirementBlockLabel({label: {en: '  '}}, 'en'),
    ).toBe('Untitled block');
    expect(
      requirementBlockInstructions({instructions: null}, 'en'),
    ).toBeNull();
  });
});

describe('describeReviewError', () => {
  it('does not show stale guidance for a non-digest 409', () => {
    const message = describeReviewError(
      new ApiError(409, 'Submission requirements are not met'),
    );

    expect(message).toContain('Submission requirements are not met');
    expect(message).toContain('refresh the checklist');
    expect(message).not.toContain('This changed since it was approved');
  });

  it('explains a lock denial in section-edit terms', () => {
    const message = describeReviewError(
      new ApiError(403, 'Your role cannot unlock this block.'),
    );

    expect(message).toContain('Your role cannot unlock this block.');
    expect(message).toContain('edit permission on that section');
    expect(message).not.toContain('review permission');
  });

  it('keeps server messages readable across review statuses', () => {
    expect(
      describeReviewError(new ApiError(403, 'Insufficient permissions')),
    ).toContain('Insufficient permissions');
    expect(
      describeReviewError(new ApiError(409, 'Submission requirements are not met')),
    ).toContain('Submission requirements are not met');
    expect(
      describeReviewError(new ApiError(422, 'A reason is required')),
    ).toContain('A reason is required');
    expect(
      describeReviewError(new ApiError(404, 'Comment thread not found')),
    ).toContain('Comment thread not found');
    expect(describeReviewError(new Error('offline'))).toBe('offline');
    expect(describeReviewError('nope')).toBe('Something went wrong.');
  });
});
