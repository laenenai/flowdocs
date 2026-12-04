import {env} from './env.js';
import type {
  TranslationProvider,
  TranslationSegment,
} from './translation-types.js';

function readSegments(value: unknown): TranslationSegment[] {
  if (!Array.isArray(value)) {
    throw new Error('Translation provider response is missing a segments array');
  }
  return value.map((item, index) => {
    if (item === null || typeof item !== 'object') {
      throw new Error(`Translation provider segment ${index} is not an object`);
    }
    const candidate = item as {blockId?: unknown; markdown?: unknown};
    if (
      typeof candidate.blockId !== 'string' ||
      typeof candidate.markdown !== 'string'
    ) {
      throw new Error(
        `Translation provider segment ${index} must have blockId and markdown strings`,
      );
    }
    return {blockId: candidate.blockId, markdown: candidate.markdown};
  });
}

export function createMockTranslationProvider(): TranslationProvider {
  return {
    name: 'mock',
    async translate({segments, targetLanguage}) {
      return segments.map((segment) => ({
        blockId: segment.blockId,
        markdown: `[${targetLanguage}] ${segment.markdown}`,
      }));
    },
  };
}

export type HttpTranslationProviderOptions = {
  url?: string;
  apiKey?: string;
  timeoutMs?: number;
};

export function createHttpTranslationProvider(
  options: HttpTranslationProviderOptions = {},
): TranslationProvider {
  const url = options.url ?? env.TRANSLATION_API_URL;
  const apiKey = options.apiKey ?? env.TRANSLATION_API_KEY;
  const timeoutMs = options.timeoutMs ?? env.TRANSLATION_TIMEOUT_MS;

  if (!url) {
    throw new Error('TRANSLATION_API_URL is not configured');
  }

  return {
    name: 'http',
    async translate({segments, sourceLanguage, targetLanguage}) {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({segments, sourceLanguage, targetLanguage}),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(
          `Translation provider failed: ${response.status}${
            body ? ` ${body.slice(0, 500)}` : ''
          }`,
        );
      }

      const payload: unknown = await response.json();
      if (payload === null || typeof payload !== 'object') {
        throw new Error('Translation provider response is not an object');
      }
      return readSegments((payload as {segments?: unknown}).segments);
    },
  };
}

export function getTranslationProvider(): TranslationProvider {
  const configured = env.TRANSLATION_PROVIDER.trim().toLowerCase();
  if (configured === 'mock') {
    return createMockTranslationProvider();
  }
  if (configured === 'http') {
    return createHttpTranslationProvider();
  }
  if (configured !== '') {
    throw new Error(
      `Unknown TRANSLATION_PROVIDER "${env.TRANSLATION_PROVIDER}"; expected "mock" or "http"`,
    );
  }
  return env.TRANSLATION_API_URL
    ? createHttpTranslationProvider()
    : createMockTranslationProvider();
}
