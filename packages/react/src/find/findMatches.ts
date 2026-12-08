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

/**
 * Finds every non-overlapping occurrence inside each text node. Cross-node
 * matches are deliberately out of scope: a phrase split by formatting or a
 * line break is not one match.
 */
export function findMatches(
  segments: readonly FindTextSegment[],
  query: string,
  options: FindOptions = {},
): FindMatch[] {
  if (query === '') {
    return [];
  }

  const matchCase = options.matchCase === true;
  const needle = matchCase ? query : query.toLowerCase();
  if (needle === '') {
    return [];
  }

  const locked = lockedBlockIds(options.blocks);
  const sections = options.sections ?? {};
  const matches: FindMatch[] = [];

  for (const segment of segments) {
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

    const haystack = matchCase ? segment.text : segment.text.toLowerCase();
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const index = haystack.indexOf(needle, from);
      if (index === -1) {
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
  }

  return matches;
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
