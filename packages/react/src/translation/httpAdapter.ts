import type {
  TranslateOptions,
  TranslationAdapter,
  TranslationSnapshot,
} from './types';

export type HttpTranslationAdapterOptions = {
  /**
   * Server origin, e.g. `https://translate.example.com`. Defaults to `''`
   * (same origin, such as the Vite dev proxy in the sandbox).
   */
  baseUrl?: string;
  /** Static headers or a function evaluated per request, e.g. an auth token. */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Abort a request after this many milliseconds. Defaults to 15000. */
  timeoutMs?: number;
  /** Injectable for tests or non-browser runtimes. Defaults to global fetch. */
  fetch?: typeof fetch;
};

export class TranslationApiError extends Error {
  status: number;
  body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'TranslationApiError';
    this.status = status;
    this.body = body;
  }
}

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * A ready-made adapter for the translation routes shipped in
 * `packages/server`. Point it at a different origin to use a service that
 * implements the same contract.
 */
export function createHttpTranslationAdapter(
  options: HttpTranslationAdapterOptions = {},
): TranslationAdapter {
  const baseUrl = trimBaseUrl(options.baseUrl ?? '');
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function request<T>(
    path: string,
    init?: RequestInit,
    signal?: AbortSignal,
  ): Promise<T> {
    const dynamicHeaders =
      typeof options.headers === 'function'
        ? await options.headers()
        : (options.headers ?? {});
    const headers = new Headers(dynamicHeaders);
    if (init?.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : null;
    const abortFromCaller = () => controller.abort();
    if (signal !== undefined) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener('abort', abortFromCaller, {once: true});
      }
    }

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new TranslationApiError(
          0,
          `Translation request timed out after ${timeoutMs}ms`,
        );
      }
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      throw new TranslationApiError(
        0,
        `Could not reach the translation API: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      signal?.removeEventListener('abort', abortFromCaller);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const body = await readBody(response);
    if (!response.ok) {
      const message =
        body !== null &&
        typeof body === 'object' &&
        'error' in body &&
        typeof (body as {error?: unknown}).error === 'string'
          ? (body as {error: string}).error
          : `Translation request failed with status ${response.status}`;
      throw new TranslationApiError(response.status, message, body);
    }
    return body as T;
  }

  function translationPath(documentId: string, language: string): string {
    return `/api/documents/${encodeURIComponent(
      documentId,
    )}/translations/${encodeURIComponent(language)}`;
  }

  return {
    async get(documentId, language, signal) {
      try {
        const result = await request<{translation: TranslationSnapshot}>(
          translationPath(documentId, language),
          {method: 'GET'},
          signal,
        );
        return result.translation;
      } catch (error) {
        if (error instanceof TranslationApiError && error.status === 404) {
          return null;
        }
        throw error;
      }
    },

    async translate(documentId, language, translateOptions?: TranslateOptions) {
      const result = await request<{translation: TranslationSnapshot}>(
        translationPath(documentId, language),
        {
          method: 'POST',
          body: JSON.stringify({
            sourceLanguage: translateOptions?.sourceLanguage,
          } satisfies TranslateOptions),
        },
      );
      return result.translation;
    },

    async remove(documentId, language) {
      await request<void>(translationPath(documentId, language), {
        method: 'DELETE',
      });
    },
  };
}
