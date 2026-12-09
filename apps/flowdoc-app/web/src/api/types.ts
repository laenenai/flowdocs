/**
 * Protocol types shared by the app's API clients and components.
 *
 * The tree surface defines its own DTOs in `trees.ts`/`review.ts`; the only
 * cross-cutting shape left is localized text, which labels can be a string or
 * a locale map. Nothing here performs I/O.
 */

/** A string, or the locales a template currently supports. */
export type LocalizedText = string | { en?: string; ar?: string };
