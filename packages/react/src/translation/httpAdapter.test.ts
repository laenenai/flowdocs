import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  TranslationApiError,
  createHttpTranslationAdapter,
} from './httpAdapter';
import type {TranslationSnapshot} from './types';

const snapshot: TranslationSnapshot = {
  documentId: 'doc-1',
  language: 'ar',
  sourceHash: 'hash-1',
  segments: [{blockId: 'b1', markdown: '[ar] Hello'}],
  updatedAt: '2026-12-04T00:00:00.000Z',
  provider: 'mock',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'content-type': 'application/json'},
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createHttpTranslationAdapter', () => {
  it('calls the documented endpoints with auth headers and bodies', async () => {
    const calls: string[] = [];
    const bodies: Array<string | undefined> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
        bodies.push(init?.body === undefined ? undefined : String(init.body));
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer token');
        const url = String(input);
        if (
          url.endsWith('/translations/ar') &&
          (init?.method ?? 'GET') === 'GET'
        ) {
          return json({translation: snapshot});
        }
        if (url.endsWith('/translations/fr') && init?.method === 'POST') {
          return json(
            {
              translation: {
                ...snapshot,
                language: 'fr',
                segments: [{blockId: 'b1', markdown: '[fr] Hello'}],
              },
            },
            201,
          );
        }
        if (url.endsWith('/translations/de') && init?.method === 'POST') {
          return json({translation: {...snapshot, language: 'de'}});
        }
        if (url.endsWith('/translations/ar') && init?.method === 'DELETE') {
          return new Response(null, {status: 204});
        }
        if (url.endsWith('/translations/missing')) {
          return json({error: 'Translation not found'}, 404);
        }
        return json({error: 'not found'}, 404);
      },
    );

    const adapter = createHttpTranslationAdapter({
      baseUrl: 'https://translate.example.com/',
      fetch: fetchMock as typeof fetch,
      headers: {Authorization: 'Bearer token'},
    });

    await expect(adapter.get('doc-1', 'ar')).resolves.toEqual(snapshot);
    await expect(
      adapter.translate('doc-1', 'fr', {sourceLanguage: 'en'}),
    ).resolves.toMatchObject({language: 'fr'});
    await expect(adapter.translate('doc-1', 'de')).resolves.toMatchObject({
      language: 'de',
    });
    await expect(adapter.remove('doc-1', 'ar')).resolves.toBeUndefined();

    expect(calls).toEqual([
      'GET https://translate.example.com/api/documents/doc-1/translations/ar',
      'POST https://translate.example.com/api/documents/doc-1/translations/fr',
      'POST https://translate.example.com/api/documents/doc-1/translations/de',
      'DELETE https://translate.example.com/api/documents/doc-1/translations/ar',
    ]);
    expect(bodies).toEqual([
      undefined,
      JSON.stringify({sourceLanguage: 'en'}),
      JSON.stringify({}),
      undefined,
    ]);
  });

  it('returns null when the snapshot does not exist', async () => {
    const adapter = createHttpTranslationAdapter({
      baseUrl: '',
      fetch: (async () => json({error: 'Translation not found'}, 404)) as typeof fetch,
    });

    await expect(adapter.get('doc-1', 'missing')).resolves.toBeNull();
  });

  it('surfaces API errors with status and message', async () => {
    const adapter = createHttpTranslationAdapter({
      baseUrl: 'https://translate.example.com',
      fetch: (async () => json({error: 'Not allowed'}, 403)) as typeof fetch,
    });

    await expect(adapter.get('doc-1', 'ar')).rejects.toMatchObject({
      name: 'TranslationApiError',
      status: 403,
      message: 'Not allowed',
    } satisfies Partial<TranslationApiError>);
  });

  it('aborts and reports a timeout when the server does not answer', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );
    const adapter = createHttpTranslationAdapter({
      baseUrl: '',
      fetch: fetchMock as unknown as typeof fetch,
      timeoutMs: 25,
    });

    const pending = adapter.get('doc-1', 'ar');
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'TranslationApiError',
      status: 0,
    });
    await vi.advanceTimersByTimeAsync(25);
    await assertion;
  });
});
