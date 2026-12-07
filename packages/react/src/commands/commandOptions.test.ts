import {describe, expect, it} from 'vitest';

import {buildCommandOptions} from './commandOptions';
import type {HostCommand} from './types';

const dateCommand: HostCommand = {
  id: 'date',
  label: 'Insert date',
  hint: 'Today',
  keywords: ['today', 'calendar'],
  run: () => undefined,
};

function build(overrides: Partial<Parameters<typeof buildCommandOptions>[0]> = {}) {
  return buildCommandOptions({
    includeAnchors: false,
    includeImages: false,
    query: '',
    ...overrides,
  });
}

describe('buildCommandOptions', () => {
  it('lists built-ins in menu order when the query is empty', () => {
    const ids = build({hostCommands: [dateCommand]}).map((option) => option.id);
    expect(ids.slice(0, 4)).toEqual(['paragraph', 'h1', 'h2', 'h3']);
    expect(ids).toContain('divider');
    expect(ids).toContain('table');
    expect(ids.at(-1)).toBe('date');
    expect(ids).not.toContain('image');
    expect(ids).not.toContain('anchor');
  });

  it('filters by label, id, and keywords', () => {
    expect(build({query: 'head'}).map((option) => option.id)).toEqual([
      'h1',
      'h2',
      'h3',
    ]);
    expect(build({query: 'numbered'}).map((option) => option.id)).toEqual([
      'number',
    ]);
    expect(build({query: 'separator'}).map((option) => option.id)).toEqual([
      'divider',
    ]);
    expect(
      build({hostCommands: [dateCommand], query: 'calendar'}).map(
        (option) => option.id,
      ),
    ).toEqual(['date']);
  });

  it('includes image and anchor only when the host enabled them', () => {
    expect(
      build({includeAnchors: true, includeImages: true}).map(
        (option) => option.id,
      ),
    ).toEqual(expect.arrayContaining(['image', 'anchor']));
    expect(
      build({includeAnchors: false, includeImages: false, query: 'image'}),
    ).toEqual([]);
  });

  it('can drop the built-ins for a host-only menu', () => {
    const ids = build({
      hostCommands: [dateCommand],
      includeBuiltins: false,
    }).map((option) => option.id);
    expect(ids).toEqual(['date']);
  });

  it('returns nothing for a query that matches nothing', () => {
    expect(build({query: 'zzz'})).toEqual([]);
  });
});
