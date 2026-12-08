import {describe, expect, it} from 'vitest';

import {
  applyTextEdits,
  FIND_MAX_MATCHES,
  FIND_MAX_SCAN_BYTES,
  findMatches,
  FindLimitError,
  planReplaceAll,
  resolveCurrentIndex,
  type FindTextSegment,
} from './findMatches';
import type {SectionPolicyMap} from '../sections/policy';

function segment(
  nodeKey: string,
  text: string,
  overrides: Partial<FindTextSegment> = {},
): FindTextSegment {
  return {nodeKey, text, ...overrides};
}

function writableSection(key: string): SectionPolicyMap[string] {
  return {
    capabilities: {comment: true, read: true, review: false, write: true},
    canUnlock: false,
    instructions: null,
    key,
    label: key,
    requiredMet: 0,
    requiredTotal: 0,
  };
}

describe('findMatches', () => {
  it('returns nothing for an empty query', () => {
    expect(findMatches([segment('1', 'Alpha alpha')], '').matches).toEqual([]);
  });

  it('matches case-insensitively by default', () => {
    const {matches} = findMatches([segment('1', 'Alpha alpha ALPHA')], 'alpha');
    expect(matches.map((match) => match.text)).toEqual([
      'Alpha',
      'alpha',
      'ALPHA',
    ]);
    expect(matches.map((match) => [match.start, match.end])).toEqual([
      [0, 5],
      [6, 11],
      [12, 17],
    ]);
  });

  it('honours the match-case toggle', () => {
    const {matches} = findMatches(
      [segment('1', 'Alpha alpha')],
      'Alpha',
      {matchCase: true},
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.text).toBe('Alpha');
  });

  it('finds multiple matches inside one node in document order', () => {
    const {matches} = findMatches(
      [segment('a', 'one two one'), segment('b', 'one')],
      'one',
    );
    expect(matches.map((match) => match.nodeKey)).toEqual(['a', 'a', 'b']);
    expect(matches.map((match) => match.start)).toEqual([0, 8, 0]);
  });

  it('does not overlap repeated matches', () => {
    const {matches} = findMatches([segment('1', 'aaaa')], 'aa');
    expect(matches.map((match) => match.start)).toEqual([0, 2]);
  });

  it('marks read-only sections ineligible without hiding them', () => {
    const sections: SectionPolicyMap = {
      finance: writableSection('finance'),
      legal: {
        ...writableSection('legal'),
        capabilities: {
          comment: true,
          read: true,
          review: false,
          write: false,
        },
      },
    };
    const {matches} = findMatches(
      [
        segment('1', 'Budget', {blockId: 'b1', sectionKey: 'finance'}),
        segment('2', 'Budget', {blockId: 'b2', sectionKey: 'legal'}),
      ],
      'budget',
      {sections},
    );
    expect(matches).toHaveLength(2);
    expect(matches[0]?.eligible).toBe(true);
    expect(matches[1]?.eligible).toBe(false);
    expect(matches[1]?.skipReason).toBe('section');
  });

  it('marks locked blocks ineligible', () => {
    const {matches} = findMatches(
      [
        segment('1', 'Budget', {blockId: 'free'}),
        segment('2', 'Budget', {blockId: 'locked'}),
      ],
      'budget',
      {
        blocks: {
          free: {blockId: 'free', label: 'Free', instructions: null, locked: false},
          locked: {blockId: 'locked', label: 'Locked', instructions: null, locked: true},
        },
      },
    );
    expect(matches[0]?.eligible).toBe(true);
    expect(matches[1]?.eligible).toBe(false);
    expect(matches[1]?.skipReason).toBe('blocked');
  });

  it('marks everything ineligible when the editor is read-only', () => {
    const {matches} = findMatches([segment('1', 'Budget')], 'budget', {
      readOnly: true,
    });
    expect(matches[0]?.skipReason).toBe('read-only');
  });
});

describe('find limits', () => {
  it('rejects text above the 2 MiB byte cap before scanning', () => {
    const text = 'a'.repeat(FIND_MAX_SCAN_BYTES + 1);
    expect(() => findMatches([segment('1', text)], 'a')).toThrow(
      FindLimitError,
    );
    try {
      findMatches([segment('1', text)], 'a');
    } catch (error) {
      expect(error).toBeInstanceOf(FindLimitError);
      expect((error as FindLimitError).code).toBe('scan-too-large');
      expect((error as FindLimitError).limitBytes).toBe(FIND_MAX_SCAN_BYTES);
      expect((error as FindLimitError).actualBytes).toBe(
        FIND_MAX_SCAN_BYTES + 1,
      );
    }
  });

  it('sums UTF-8 bytes across all text segments', () => {
    const text = 'a'.repeat(FIND_MAX_SCAN_BYTES);
    expect(() =>
      findMatches([segment('1', text), segment('2', 'b')], 'missing'),
    ).toThrow(FindLimitError);
  });

  it('measures UTF-8 bytes rather than UTF-16 code units', () => {
    // Each "é" is one UTF-16 code unit but two UTF-8 bytes, so this stays
    // below the code-unit count yet is over the byte cap.
    const text = 'é'.repeat(FIND_MAX_SCAN_BYTES / 2 + 1);
    expect(text.length).toBeLessThan(FIND_MAX_SCAN_BYTES);
    expect(() => findMatches([segment('1', text)], 'missing')).toThrow(
      FindLimitError,
    );
  });

  it('still scans exactly 2 MiB', () => {
    const text = `${'a'.repeat(FIND_MAX_SCAN_BYTES - 1)}z`;
    const result = findMatches([segment('1', text)], 'z');
    expect(result.truncated).toBe(false);
    expect(result.matches.map((match) => [match.start, match.end])).toEqual([
      [FIND_MAX_SCAN_BYTES - 1, FIND_MAX_SCAN_BYTES],
    ]);
  });

  it('returns exactly 2,000 matches without truncation', () => {
    const result = findMatches(
      [segment('1', 'a'.repeat(FIND_MAX_MATCHES))],
      'a',
    );
    expect(result.truncated).toBe(false);
    expect(result.matches).toHaveLength(FIND_MAX_MATCHES);
  });

  it('truncates at 2,000 when a 2,001st match exists', () => {
    const result = findMatches(
      [segment('1', 'a'.repeat(FIND_MAX_MATCHES + 1))],
      'a',
    );
    expect(result.truncated).toBe(true);
    expect(result.matches).toHaveLength(FIND_MAX_MATCHES);
    expect(result.matches.at(-1)?.start).toBe(FIND_MAX_MATCHES - 1);
  });

  it('keeps case-sensitive matching and eligibility at the match cap', () => {
    const result = findMatches(
      [segment('1', 'a'.repeat(FIND_MAX_MATCHES + 1))],
      'a',
      {matchCase: true, readOnly: true},
    );
    expect(result.truncated).toBe(true);
    expect(result.matches).toHaveLength(FIND_MAX_MATCHES);
    expect(result.matches.every((match) => match.skipReason === 'read-only'))
      .toBe(true);
  });
});

describe('planReplaceAll', () => {
  it('plans only eligible matches and counts policy skips', () => {
    const {matches} = findMatches(
      [
        segment('1', 'Budget budget', {blockId: 'free'}),
        segment('2', 'Budget', {blockId: 'locked'}),
      ],
      'budget',
      {
        blocks: {
          free: {blockId: 'free', label: 'Free', instructions: null, locked: false},
          locked: {blockId: 'locked', label: 'Locked', instructions: null, locked: true},
        },
      },
    );
    const plan = planReplaceAll(matches, 'Cost');
    expect(plan.replaced).toBe(2);
    expect(plan.policySkipped).toBe(1);
    expect(plan.skipped).toBe(1);
    expect(plan.edits.map((edit) => edit.start)).toEqual([0, 7]);
  });

  it('is a no-op for an empty replacement', () => {
    const {matches} = findMatches([segment('1', 'Budget')], 'budget');
    expect(planReplaceAll(matches, '')).toEqual({
      edits: [],
      policySkipped: 0,
      replaced: 0,
      skipped: 0,
    });
  });
});

describe('applyTextEdits', () => {
  it('preserves surrounding text and applies edits right-to-left', () => {
    const result = applyTextEdits('one two one', [
      {
        end: 3,
        expected: 'one',
        nodeKey: '1',
        replacement: '1',
        start: 0,
      },
      {
        end: 11,
        expected: 'one',
        nodeKey: '1',
        replacement: '1',
        start: 8,
      },
    ]);
    expect(result.text).toBe('1 two 1');
    expect(result.applied).toBe(2);
    expect(result.stale).toBe(0);
  });

  it('drops an edit whose expected text changed', () => {
    const result = applyTextEdits('one two three', [
      {
        end: 3,
        expected: 'one',
        nodeKey: '1',
        replacement: '1',
        start: 0,
      },
      {
        end: 7,
        expected: 'two',
        nodeKey: '1',
        replacement: '2',
        start: 4,
      },
    ].map((edit) => (edit.start === 4 ? {...edit, expected: 'TWO'} : edit)));
    expect(result.text).toBe('1 two three');
    expect(result.applied).toBe(1);
    expect(result.stale).toBe(1);
  });
});

describe('resolveCurrentIndex', () => {
  it('keeps the exact current match', () => {
    const {matches} = findMatches([segment('1', 'a a a')], 'a');
    const {matches: next} = findMatches([segment('1', 'a a a')], 'a');
    expect(resolveCurrentIndex(matches[1]!, next)).toBe(1);
  });

  it('falls back to the same node after the previous offset', () => {
    const before = findMatches([segment('1', 'one two')], 'two').matches[0]!;
    const {matches: next} = findMatches(
      [segment('1', 'one two two')],
      'two',
    );
    expect(resolveCurrentIndex(before, next)).toBe(0);
  });

  it('returns -1 when no matches remain', () => {
    expect(resolveCurrentIndex(null, [])).toBe(-1);
  });
});
