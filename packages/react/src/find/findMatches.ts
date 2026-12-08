import {
  canEditSection,
  isBlockLocked,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from '../sections/policy';

/**
 * The plain-text projection of one Lexical text node. `sectionKey` and
 * `blockId` are resolved from the live tree when the snapshot is taken, so a
 * moved block is judged by where it is now rather than where it was.
 */
export type FindTextSegment = {
  nodeKey: string;
  text: string;
  sectionKey?: string | null;
  blockId?: string | null;
  /** Stable ordinal of this text node inside its block (pre-order). */
  blockTextIndex?: number;
};

/** Why a match cannot be replaced. Search still finds and navigates to it. */
export type FindSkipReason = 'read-only' | 'section' | 'blocked';

export type FindMatch = {
  /** Stable while the node text and offsets are unchanged. */
  id: string;
  nodeKey: string;
  /** Inclusive start offset in the text node. */
  start: number;
  /** Exclusive end offset in the text node. */
  end: number;
  /** The matched text exactly as it appears in the document. */
  text: string;
  sectionKey: string | null;
  blockId: string | null;
  blockTextIndex: number;
  eligible: boolean;
  skipReason: FindSkipReason | null;
};

export type FindOptions = {
  /** When false (the default), matching is case-insensitive. */
  matchCase?: boolean;
  readOnly?: boolean;
  sections?: SectionPolicyMap;
  blocks?: BlockPolicyMap;
};

/**
 * The client finder measures the normalized text it scans in UTF-8 bytes, not
 * UTF-16 code units. This matches the release gate's 2 MiB claim and means a
 * multi-byte character is charged its actual storage cost. The bound spans all
 * supplied segments and is enforced before the first match lookup.
 */
export const FIND_MAX_SCAN_BYTES = 2 * 1024 * 1024;

/**
 * The maximum number of matches returned from one search. The finder stops at
 * this bound and reports `truncated` instead of silently dropping matches.
 */
export const FIND_MAX_MATCHES = 2_000;

export type FindLimitErrorCode = 'scan-too-large';

/**
 * Raised before the match scan when the normalized search text exceeds
 * {@link FIND_MAX_SCAN_BYTES}. Hosts should surface this as a user-visible
 * limit outcome rather than a generic failure.
 */
export class FindLimitError extends Error {
  readonly code: FindLimitErrorCode = 'scan-too-large';
  readonly actualBytes: number;
  readonly limitBytes: number;

  constructor(actualBytes: number, limitBytes = FIND_MAX_SCAN_BYTES) {
    super(
      `Search text is too large to scan (${actualBytes} bytes; limit ${limitBytes}).`,
    );
    this.name = 'FindLimitError';
    this.actualBytes = actualBytes;
    this.limitBytes = limitBytes;
  }
}

export type FindMatchesResult = {
  matches: FindMatch[];
  /** True when more matches existed than {@link FIND_MAX_MATCHES}. */
  truncated: boolean;
};

export type TextEdit = {
  nodeKey: string;
  start: number;
  end: number;
  /** The text the snapshot expected at `[start, end)`. */
  expected: string;
  replacement: string;
  /** Stable collaboration target; local nodeKey is never sent as authority. */
  blockId?: string | null;
  blockTextIndex?: number;
};

export type ReplacePlan = {
  edits: TextEdit[];
  /** Eligible matches in the plan. */
  replaced: number;
  /** Matches skipped because of document policy. */
  skipped: number;
  policySkipped: number;
};

export type TextEditResult = {
  text: string;
  applied: number;
  stale: number;
};

/** The ids of every block the host marked locked. */
export function lockedBlockIds(
  blocks: BlockPolicyMap | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (blocks === undefined) {
    return ids;
  }
  for (const block of Object.values(blocks)) {
    if (block.locked) {
      ids.add(block.blockId);
    }
  }
  return ids;
}

function matchId(nodeKey: string, start: number, end: number): string {
  return `${nodeKey}:${start}:${end}`;
}

/** Length of `text` encoded as UTF-8 without allocating a byte buffer. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        // A lone surrogate encodes as the three-byte replacement character.
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Finds every non-overlapping occurrence inside each text node. Cross-node
 * matches are deliberately out of scope: a phrase split by formatting or a
 * line break is not one match.
 *
 * The normalized text is capped at {@link FIND_MAX_SCAN_BYTES} UTF-8 bytes;
 * larger input throws {@link FindLimitError} before any match is searched. At
 * most {@link FIND_MAX_MATCHES} matches are returned, with `truncated` set when
 * more exist. Case sensitivity, overlap, and eligibility rules are unchanged
 * at and below both bounds.
 */
export function findMatches(
  segments: readonly FindTextSegment[],
  query: string,
  options: FindOptions = {},
): FindMatchesResult {
  if (query === '') {
    return {matches: [], truncated: false};
  }

  const matchCase = options.matchCase === true;
  const needle = matchCase ? query : query.toLowerCase();
  if (needle === '') {
    return {matches: [], truncated: false};
  }

  // Normalize and size the exact text the scan will read. The byte cap is
  // checked before the first match lookup so an over-limit document is
  // rejected rather than partially searched.
  const haystacks: Array<{haystack: string; segment: FindTextSegment}> = [];
  let scanBytes = 0;
  for (const segment of segments) {
    const haystack = matchCase ? segment.text : segment.text.toLowerCase();
    scanBytes += utf8ByteLength(haystack);
    if (scanBytes > FIND_MAX_SCAN_BYTES) {
      throw new FindLimitError(scanBytes);
    }
    haystacks.push({haystack, segment});
  }

  const locked = lockedBlockIds(options.blocks);
  const sections = options.sections ?? {};
  const matches: FindMatch[] = [];
  let truncated = false;

  for (const {haystack, segment} of haystacks) {
    const sectionKey = segment.sectionKey ?? null;
    const blockId = segment.blockId ?? null;
    let skipReason: FindSkipReason | null = null;
    if (options.readOnly === true) {
      skipReason = 'read-only';
    } else if (!canEditSection(sections, sectionKey)) {
      skipReason = 'section';
    } else if (isBlockLocked(locked, blockId)) {
      skipReason = 'blocked';
    }

    let from = 0;
    while (from <= haystack.length - needle.length) {
      const index = haystack.indexOf(needle, from);
      if (index === -1) {
        break;
      }
      if (matches.length >= FIND_MAX_MATCHES) {
        truncated = true;
        break;
      }
      const end = index + needle.length;
      matches.push({
        blockId,
        blockTextIndex: segment.blockTextIndex ?? 0,
        eligible: skipReason === null,
        end,
        id: matchId(segment.nodeKey, index, end),
        nodeKey: segment.nodeKey,
        sectionKey,
        skipReason,
        start: index,
        text: segment.text.slice(index, end),
      });
      from = index + Math.max(needle.length, 1);
    }
    if (truncated) {
      break;
    }
  }

  return {matches, truncated};
}

/**
 * Turns the eligible matches into per-node edits. The plugin applies them in
 * one update; stale text is re-validated at apply time so a collaborative
 * change between search and replace never shifts unrelated text.
 *
 * An empty replacement is a no-op: this slice never deletes matches.
 */
export function planReplaceAll(
  matches: readonly FindMatch[],
  replacement: string,
): ReplacePlan {
  if (replacement === '') {
    return {edits: [], policySkipped: 0, replaced: 0, skipped: 0};
  }

  const edits: TextEdit[] = [];
  let policySkipped = 0;
  for (const match of matches) {
    if (!match.eligible) {
      policySkipped += 1;
      continue;
    }
    edits.push({
      blockId: match.blockId,
      blockTextIndex: match.blockTextIndex,
      end: match.end,
      expected: match.text,
      nodeKey: match.nodeKey,
      replacement,
      start: match.start,
    });
  }

  return {
    edits,
    policySkipped,
    replaced: edits.length,
    skipped: policySkipped,
  };
}

/**
 * Applies non-overlapping edits to one text node's content. Edits are applied
 * right-to-left so earlier offsets stay valid; each edit re-checks its
 * expected substring and is dropped as stale when the document moved.
 */
export function applyTextEdits(
  text: string,
  edits: readonly TextEdit[],
): TextEditResult {
  const sorted = [...edits].sort(
    (left, right) => right.start - left.start || right.end - left.end,
  );
  let next = text;
  let applied = 0;
  let stale = 0;

  for (const edit of sorted) {
    if (
      edit.start < 0 ||
      edit.end > next.length ||
      edit.start > edit.end ||
      next.slice(edit.start, edit.end) !== edit.expected
    ) {
      stale += 1;
      continue;
    }
    next =
      next.slice(0, edit.start) + edit.replacement + next.slice(edit.end);
    applied += 1;
  }

  return {applied, stale, text: next};
}

/**
 * Keeps the caret on the same match when possible. When the exact range is
 * gone (for example after a replacement), it stays in the same node at or
 * after the previous offset; otherwise the first match wins.
 */
export function resolveCurrentIndex(
  previous: FindMatch | null,
  next: readonly FindMatch[],
): number {
  if (next.length === 0) {
    return -1;
  }
  if (previous !== null) {
    const exact = next.findIndex((match) => match.id === previous.id);
    if (exact !== -1) {
      return exact;
    }
    for (let index = 0; index < next.length; index += 1) {
      const match = next[index]!;
      if (
        match.nodeKey === previous.nodeKey &&
        match.start >= previous.start
      ) {
        return index;
      }
    }
  }
  return 0;
}
