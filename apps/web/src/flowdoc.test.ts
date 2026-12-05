// @vitest-environment node
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  ApiError,
  exportFlowdoc,
  getErrorMessage,
  importFlowdoc,
  setApiAccessToken,
  type FlowdocExportResult,
} from './api';
import {
  FLOWDOC_IMPORT_MAX_BYTES,
  flowdocExportDeniedMessage,
  mergeImportedDocument,
  parseFlowdocFilename,
  validateFlowdocImportFile,
} from './flowdoc';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';

const fetchMock = vi.fn<typeof fetch>();

/** The most recent fetch invocation, with the narrow types our client uses. */
function lastFetchCall(): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1);
  if (call === undefined) {
    throw new Error('Expected fetch to have been called.');
  }
  return { url: String(call[0]), init: call[1] ?? {} };
}

function zipResponse(
  headers: Record<string, string> = {},
  body = 'zip-bytes',
): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'X-FlowDoc-Profile': 'archive',
      'X-FlowDoc-Revision': '42',
      'Content-Disposition':
        `attachment; filename="msa.flowdoc"; filename*=UTF-8''msa%202026.flowdoc`,
      ...headers,
    },
  });
}

function importResponse(
  body: unknown = {
    document: {
      id: DOCUMENT_ID,
      bucket: 'default',
      key: 'contracts/imported-msa',
      address: 'default/contracts/imported-msa',
      title: 'Imported MSA',
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
    manifest: {format: 'flowdoc'},
    warnings: ['History skipped'],
  },
  status = 201,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'Content-Type': 'application/json'},
  });
}

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({error: message, code: 'Code'}), {
    status,
    headers: {'Content-Type': 'application/json'},
  });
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

describe('parseFlowdocFilename', () => {
  it('prefers the RFC 5987 filename* over the plain filename', () => {
    const header = `attachment; filename="msa.flowdoc"; filename*=UTF-8''msa%202026.flowdoc`;
    expect(parseFlowdocFilename(header)).toBe('msa 2026.flowdoc');
  });

  it('keeps the plain filename when there is no filename*', () => {
    expect(parseFlowdocFilename('attachment; filename="report.flowdoc"')).toBe(
      'report.flowdoc',
    );
    expect(parseFlowdocFilename('attachment; filename=plain.flowdoc')).toBe(
      'plain.flowdoc',
    );
  });

  it('falls back to the plain filename when filename* cannot be decoded', () => {
    const header = `attachment; filename="safe.flowdoc"; filename*=UTF-8''%E0%A4%A`;
    expect(parseFlowdocFilename(header)).toBe('safe.flowdoc');
  });

  it('strips path components and control characters', () => {
    expect(
      parseFlowdocFilename('attachment; filename="../../etc/passwd"'),
    ).toBe('passwd');
    expect(
      parseFlowdocFilename('attachment; filename="..\\\\..\\\\c:/tmp/x.flowdoc"'),
    ).toBe('x.flowdoc');
    const withControls = `attachment; filename="${'a'}\x00\x1f${'b.flowdoc'}"`;
    expect(parseFlowdocFilename(withControls)).toBe('ab.flowdoc');
    expect(parseFlowdocFilename('filename*=UTF-8\'\'%2e%2e/evil.flowdoc')).toBe(
      'evil.flowdoc',
    );
  });

  it('rejects empty, dot, and dotdot results', () => {
    expect(parseFlowdocFilename(null)).toBeNull();
    expect(parseFlowdocFilename('')).toBeNull();
    expect(parseFlowdocFilename('attachment')).toBeNull();
    expect(parseFlowdocFilename('attachment; filename=".."')).toBeNull();
    expect(parseFlowdocFilename('attachment; filename="   "')).toBeNull();
  });
});

describe('validateFlowdocImportFile', () => {
  it('accepts files up to and including 100 MiB', () => {
    expect(validateFlowdocImportFile({size: 0})).toBeNull();
    expect(validateFlowdocImportFile({size: 1024})).toBeNull();
    expect(
      validateFlowdocImportFile({size: FLOWDOC_IMPORT_MAX_BYTES}),
    ).toBeNull();
  });

  it('rejects files above 100 MiB with a readable message', () => {
    const message = validateFlowdocImportFile({
      size: FLOWDOC_IMPORT_MAX_BYTES * 2,
    });
    expect(message).toMatch(/100 MiB/);
    expect(message).toMatch(/200 MiB/);
    expect(typeof message).toBe('string');
  });
});

describe('flowdocExportDeniedMessage', () => {
  it('explains the owner-only rule for the archive profile', () => {
    const message = flowdocExportDeniedMessage('archive');
    expect(message).toMatch(/owner-only/i);
    expect(message).toMatch(/archive profile/i);
  });

  it('uses a generic permission message for the content profile', () => {
    const message = flowdocExportDeniedMessage('content');
    expect(message).toMatch(/permission/i);
    expect(message).not.toMatch(/owner-only/i);
    expect(message).not.toMatch(/archive/i);
  });
});

describe('mergeImportedDocument', () => {
  const entry = (id: string, key: string) => ({ id, key });

  it('prepends an imported document that matches the prefix', () => {
    const existing = [entry('a', 'contracts/old'), entry('b', 'zeta')];
    const next = mergeImportedDocument(
      existing,
      entry('new', 'contracts/fresh'),
      'contracts/',
    );
    expect(next?.map((document) => document.id)).toEqual([
      'new',
      'a',
      'b',
    ]);
  });

  it('returns only the imported document when the list is not loaded yet', () => {
    const next = mergeImportedDocument(null, entry('new', 'contracts/fresh'), '');
    expect(next?.map((document) => document.id)).toEqual(['new']);
  });

  it('leaves the list untouched when the key is outside the prefix', () => {
    const existing = [entry('a', 'contracts/msa')];
    expect(
      mergeImportedDocument(existing, entry('new', 'templates/x'), 'contracts/'),
    ).toBe(existing);
  });

  it('keeps an empty prefix matching every key', () => {
    const next = mergeImportedDocument([], entry('new', 'anywhere/at/all'), '');
    expect(next?.map((document) => document.id)).toEqual(['new']);
  });

  it('replaces an existing entry with the same document id', () => {
    const existing = [entry('dup', 'contracts/msa'), entry('b', 'contracts/other')];
    const next = mergeImportedDocument(
      existing,
      entry('dup', 'contracts/msa'),
      'contracts/',
    );
    expect(next?.map((document) => document.id)).toEqual(['dup', 'b']);
  });
});

describe('exportFlowdoc', () => {
  it('sends the profile and includeHistory query with auth and no content type', async () => {
    setApiAccessToken('token-abc');
    fetchMock.mockResolvedValueOnce(zipResponse());

    const result = await exportFlowdoc(DOCUMENT_ID, {
      profile: 'archive',
      includeHistory: true,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const {url, init} = lastFetchCall();
    expect(url).toBe(
      `/api/documents/${DOCUMENT_ID}/export?profile=archive&includeHistory=true`,
    );
    expect(init.method).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer token-abc');
    expect(headers.get('accept')).toBe('application/zip');
    expect(headers.has('content-type')).toBe(false);

    expect(result.blob).toBeInstanceOf(Blob);
    expect(await result.blob.text()).toBe('zip-bytes');
    expect(result.filename).toBe('msa 2026.flowdoc');
    expect(result.profile).toBe('archive');
    expect(result.revision).toBe(42);
  });

  it('omits the query when no options are given', async () => {
    fetchMock.mockResolvedValueOnce(zipResponse());

    await exportFlowdoc(DOCUMENT_ID);

    const {url} = lastFetchCall();
    expect(url).toBe(`/api/documents/${DOCUMENT_ID}/export`);
  });

  it('sends no authorization header without a token', async () => {
    fetchMock.mockResolvedValueOnce(zipResponse());

    await exportFlowdoc(DOCUMENT_ID, {profile: 'content'});

    const headers = new Headers(lastFetchCall().init.headers);
    expect(headers.has('authorization')).toBe(false);
  });

  it('falls back to document.flowdoc when the header is unusable', async () => {
    fetchMock.mockResolvedValueOnce(zipResponse({'Content-Disposition': ''}));

    const result = await exportFlowdoc(DOCUMENT_ID);
    expect(result.filename).toBe('document.flowdoc');
  });

  it('reports a null revision when the revision header is empty', async () => {
    fetchMock.mockResolvedValueOnce(zipResponse({'X-FlowDoc-Revision': ''}));

    const result = await exportFlowdoc(DOCUMENT_ID);
    expect(result.revision).toBeNull();
  });

  it('uses the requested profile when the profile header is missing', async () => {
    fetchMock.mockResolvedValueOnce(
      zipResponse({'X-FlowDoc-Profile': ''}, 'bytes'),
    );

    const result = await exportFlowdoc(DOCUMENT_ID, {profile: 'content'});
    expect(result.profile).toBe('content');
  });

  it('exposes a 403 as an ApiError carrying the server message', async () => {
    setApiAccessToken('token-abc');
    fetchMock.mockResolvedValueOnce(
      errorResponse(403, 'Archive export requires the owner role'),
    );

    let thrown: unknown;
    try {
      await exportFlowdoc(DOCUMENT_ID, {profile: 'archive'});
    } catch (error: unknown) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ApiError);
    const apiError = thrown as ApiError;
    expect(apiError.status).toBe(403);
    expect(apiError.message).toBe('Archive export requires the owner role');
    expect(getErrorMessage(apiError)).toBe(
      'Archive export requires the owner role',
    );
  });

  it('wraps network failures as a status-0 ApiError', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(exportFlowdoc(DOCUMENT_ID)).rejects.toMatchObject({
      status: 0,
      message: 'Could not reach the API: fetch failed',
    });
  });
});

describe('importFlowdoc', () => {
  const archiveFile = (): File =>
    new File(['zip-bytes'], 'backup.flowdoc', {type: 'application/zip'});

  it('posts multipart fields with auth and no JSON content type', async () => {
    setApiAccessToken('token-abc');
    fetchMock.mockResolvedValueOnce(importResponse());
    const file = archiveFile();

    const result = await importFlowdoc('default', file, {
      key: 'contracts/msa',
      title: 'Master services agreement',
      includeHistory: false,
    });

    const {url, init} = lastFetchCall();
    expect(url).toBe('/api/buckets/default/documents/import');
    expect(init.method).toBe('POST');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer token-abc');
    // The browser sets the multipart Content-Type with its boundary. Setting
    // one manually would strip the boundary and break the upload.
    expect(headers.has('content-type')).toBe(false);

    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.get('file')).toBe(file);
    expect(form.get('key')).toBe('contracts/msa');
    expect(form.get('title')).toBe('Master services agreement');
    expect(form.get('includeHistory')).toBe('false');

    expect(result.document.id).toBe(DOCUMENT_ID);
    expect(result.document.title).toBe('Imported MSA');
    expect(result.warnings).toEqual(['History skipped']);
  });

  it('sends only the file when no options are given', async () => {
    fetchMock.mockResolvedValueOnce(importResponse());
    const file = archiveFile();

    await importFlowdoc('default', file);

    const form = lastFetchCall().init.body as FormData;
    expect(form.get('file')).toBe(file);
    expect(form.has('key')).toBe(false);
    expect(form.has('title')).toBe(false);
    expect(form.has('includeHistory')).toBe(false);
  });

  it('encodes bucket names in the URL', async () => {
    fetchMock.mockResolvedValueOnce(importResponse());

    await importFlowdoc('drafts 2026', archiveFile());

    const {url} = lastFetchCall();
    expect(url).toBe('/api/buckets/drafts%202026/documents/import');
  });

  it('sends no authorization header without a token', async () => {
    fetchMock.mockResolvedValueOnce(importResponse());

    await importFlowdoc('default', archiveFile());

    const headers = new Headers(lastFetchCall().init.headers);
    expect(headers.has('authorization')).toBe(false);
  });

  it('defaults warnings to an empty list when none are returned', async () => {
    fetchMock.mockResolvedValueOnce(
      importResponse({
        document: {
          id: DOCUMENT_ID,
          bucket: 'default',
          key: 'k',
          address: 'default/k',
          title: 'T',
          createdAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
      }),
    );

    const result = await importFlowdoc('default', archiveFile());
    expect(result.warnings).toEqual([]);
  });

  it.each([403, 409, 413, 422])(
    'surfaces a %d response as a readable ApiError',
    async (status) => {
      fetchMock.mockResolvedValueOnce(
        errorResponse(status, `Server explanation ${status}`),
      );

      let thrown: unknown;
      try {
        await importFlowdoc('default', archiveFile());
      } catch (error: unknown) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(ApiError);
      const apiError = thrown as ApiError;
      expect(apiError.status).toBe(status);
      expect(apiError.message).toBe(`Server explanation ${status}`);
      expect(getErrorMessage(apiError)).toBe(`Server explanation ${status}`);
    },
  );

  it('rejects a 201 body that is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('<html>not json</html>', {
        status: 201,
        headers: {'Content-Type': 'text/html'},
      }),
    );

    await expect(importFlowdoc('default', archiveFile())).rejects.toThrow(
      /invalid FlowDoc import response/i,
    );
  });

  it('rejects a 201 body without a document', async () => {
    fetchMock.mockResolvedValueOnce(importResponse({warnings: []}));

    await expect(importFlowdoc('default', archiveFile())).rejects.toThrow(
      /did not return the imported document/i,
    );
  });

  it('wraps network failures as a status-0 ApiError', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(importFlowdoc('default', archiveFile())).rejects.toMatchObject(
      {status: 0, message: 'Could not reach the API: fetch failed'},
    );
  });
});

describe('client hygiene', () => {
  it('never logs or leaks the bearer token or archive bytes', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      setApiAccessToken('secret-token-value');
      const secretFile = new File(['SECRET-ARCHIVE-BYTES'], 'secret.flowdoc', {
        type: 'application/zip',
      });
      fetchMock
        .mockResolvedValueOnce(errorResponse(403, 'denied'))
        .mockResolvedValueOnce(errorResponse(413, 'too large'));

      const errors: unknown[] = [];
      errors.push(
        await exportFlowdoc(DOCUMENT_ID, {profile: 'archive'}).catch(
          (error: unknown) => error,
        ),
      );
      errors.push(
        await importFlowdoc('default', secretFile).catch(
          (error: unknown) => error,
        ),
      );

      const described = errors.map((error) => getErrorMessage(error)).join(' ');
      expect(described).not.toContain('secret-token-value');
      expect(described).not.toContain('SECRET-ARCHIVE-BYTES');
      for (const spy of [logSpy, warnSpy, errorSpy]) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('does not log bytes on the success path either', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const file = new File(['QUIET-SUCCESS-BYTES'], 'ok.flowdoc', {
        type: 'application/zip',
      });
      fetchMock
        .mockResolvedValueOnce(zipResponse({}, 'QUIET-EXPORT-BYTES'))
        .mockResolvedValueOnce(importResponse());

      const exported: FlowdocExportResult = await exportFlowdoc(DOCUMENT_ID);
      await importFlowdoc('default', file);

      const streamed = JSON.stringify([
        String(await exported.blob.text()),
        file.name,
      ]);
      expect(streamed).toContain('QUIET-EXPORT-BYTES'); // blob reaches the caller
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });
});
