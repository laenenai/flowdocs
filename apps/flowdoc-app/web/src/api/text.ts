import type { LocalizedText } from './types';

/**
 * Resolves a localized value for `locale`, falling back to English and then to
 * any non-blank translation. Blank strings are treated as missing.
 */
export function localizedText(
  value: LocalizedText | null | undefined,
  locale = 'en',
): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }

  const translations = value as Record<string, string | undefined>;
  const preferred = translations[locale];
  if (typeof preferred === 'string' && preferred.trim() !== '') {
    return preferred;
  }

  const english = translations.en;
  if (typeof english === 'string' && english.trim() !== '') {
    return english;
  }

  for (const candidate of Object.values(translations)) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate;
    }
  }

  return '';
}
