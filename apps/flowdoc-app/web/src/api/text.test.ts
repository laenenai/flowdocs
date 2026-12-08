import { describe, expect, it } from 'vitest';
import { localizedText } from './text';

describe('localizedText', () => {
  it('prefers the requested locale, then English, then the first value', () => {
    expect(localizedText({ en: 'Finance', ar: 'المالية' }, 'ar')).toBe('المالية');
    expect(localizedText({ ar: 'المالية' }, 'ar')).toBe('المالية');
    expect(localizedText({ ar: 'المالية' })).toBe('المالية');
  });

  it('ignores blank values and missing input', () => {
    expect(localizedText({ en: '  ', ar: 'المالية' }, 'en')).toBe('المالية');
    expect(localizedText({ en: '' }, 'en')).toBe('');
    expect(localizedText(null)).toBe('');
    expect(localizedText('plain')).toBe('plain');
  });
});
