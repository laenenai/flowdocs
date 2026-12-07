import type {ComponentType} from 'react';

/** The only data a mention stores in the document. Identity is host-owned. */
export type MentionPayload = {
  id: string;
  label: string;
};

/** One row returned by the host people search. */
export type MentionCandidate = MentionPayload & {
  /** Optional secondary line, for example a team or email. */
  detail?: string;
};

/**
 * Host-supplied mention integration. Without it, typing `@` stays plain text
 * and existing mentions still render their stored label.
 */
export type MentionsConfig = {
  /**
   * Return candidates for a query. Called with an empty query when the menu
   * opens, so the host can suggest recent or relevant people. The signal is
   * aborted when the query changes or the menu closes. Hoist this config
   * object (module level or `useMemo`) so its identity stays stable; a new
   * object restarts the search.
   */
  search: (
    query: string,
    signal?: AbortSignal,
  ) => Promise<MentionCandidate[]> | MentionCandidate[];
  /** Optional renderer for a mention chip. Falls back to the stored label. */
  render?: ComponentType<{mention: MentionPayload}>;
  /** Optional click/activation handler for a rendered mention. */
  onOpen?: (mention: MentionPayload) => void;
  /** Maximum candidates shown. Defaults to 8. */
  maxResults?: number;
};
