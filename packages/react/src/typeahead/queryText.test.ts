import {describe, expect, it} from 'vitest';

import {queryTextParts} from './queryText';

describe('queryTextParts', () => {
  it('keeps text before the trigger and after the caret', () => {
    expect(queryTextParts('Budget /table now', '/table')).toEqual({
      before: 'Budget ',
      after: ' now',
    });
  });

  it('uses the last match so earlier slashes survive', () => {
    expect(queryTextParts('a / b /tab', '/tab')).toEqual({
      before: 'a / b ',
      after: '',
    });
  });

  it('falls back to the whole text when the match is absent', () => {
    expect(queryTextParts('plain', '/x')).toEqual({before: 'plain', after: ''});
  });

  it('handles an empty matching string', () => {
    expect(queryTextParts('plain', '')).toEqual({before: 'plain', after: ''});
  });
});
