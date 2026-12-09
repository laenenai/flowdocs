// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SectionChecks } from './SectionChecks';
import type { CheckResult } from '../api/review';

afterEach(cleanup);

function check(overrides: Partial<CheckResult> & Pick<CheckResult, 'id' | 'status' | 'severity'>): CheckResult {
  return {
    kind: 'block_filled',
    blockId: 'block-1',
    message: 'Check message',
    checkVersion: 1,
    evaluatedAt: '2026-12-09T00:00:00Z',
    ...overrides,
  };
}

describe('SectionChecks', () => {
  it('renders blocking and advisory checks with their tones and messages', () => {
    render(
      <SectionChecks
        checks={[
          check({
            id: 'summary-filled',
            status: 'fail',
            severity: 'blocking',
            message: 'Fill in the summary.',
          }),
          check({
            id: 'optional-note',
            status: 'pass',
            severity: 'advisory',
            message: 'Add a note if useful.',
          }),
        ]}
      />,
    );

    const blocking = screen.getByText('Fill in the summary.').closest('li');
    expect(blocking?.className).toContain('is-blocking');
    expect(blocking?.className).toContain('is-fail');

    const advisory = screen.getByText('Add a note if useful.').closest('li');
    expect(advisory?.className).toContain('is-advisory');
    expect(advisory?.className).toContain('is-pass');
  });

  it('renders a summary whose counts equal the checks it lists', () => {
    render(
      <SectionChecks
        checks={[
          check({ id: 'a', status: 'pass', severity: 'blocking' }),
          check({ id: 'b', status: 'fail', severity: 'blocking' }),
          check({ id: 'c', status: 'pass', severity: 'advisory' }),
        ]}
      />,
    );

    expect(screen.getByText(/3 checks/)).toBeTruthy();
    expect(screen.getByText(/2 blocking/)).toBeTruthy();
    expect(screen.getByText(/1 advisory/)).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('says so when there are no checks', () => {
    render(<SectionChecks checks={[]} />);
    expect(screen.getByText(/No checks/)).toBeTruthy();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });
});
