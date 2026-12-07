/**
 * Splits text around the last occurrence of a typeahead match. The match
 * includes the trigger character (`/table` or `@fin`), so the caller keeps
 * whatever the writer typed before it and any text after the caret.
 */
export function queryTextParts(
  text: string,
  matchingString: string,
): {before: string; after: string} {
  if (matchingString === '') {
    return {before: text, after: ''};
  }
  const index = text.lastIndexOf(matchingString);
  if (index < 0) {
    return {before: text, after: ''};
  }
  return {
    before: text.slice(0, index),
    after: text.slice(index + matchingString.length),
  };
}
