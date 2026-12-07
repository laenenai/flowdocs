// @vitest-environment jsdom
import {cleanup, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it} from 'vitest';

import {MentionRenderer} from './MentionNode';
import {MentionsProvider} from './MentionsContext';
import type {MentionsConfig} from './types';

afterEach(cleanup);

const payload = {id: 'u-17', label: 'Finance Reviewer'};
const search: MentionsConfig['search'] = () => [];

describe('MentionRenderer', () => {
  it('renders the stored label without a host adapter', () => {
    render(<MentionRenderer mention={payload} />);
    expect(screen.getByText('Finance Reviewer')).toBeTruthy();
  });

  it('uses the host renderer when one is supplied', () => {
    render(
      <MentionsProvider
        config={{
          search,
          render: ({mention}) => (
            <span data-testid="profile">@{mention.label} · {mention.id}</span>
          ),
        }}
      >
        <MentionRenderer mention={payload} />
      </MentionsProvider>,
    );
    expect(screen.getByTestId('profile').textContent).toBe(
      '@Finance Reviewer · u-17',
    );
  });

  it('falls back to the label when the host renderer throws', () => {
    const Broken = () => {
      throw new Error('no profile service');
    };
    render(
      <MentionsProvider config={{search, render: Broken}}>
        <MentionRenderer mention={payload} />
      </MentionsProvider>,
    );
    expect(screen.getByText('Finance Reviewer')).toBeTruthy();
  });

  it('calls onOpen when the default renderer is interactive', () => {
    let opened: string | null = null;
    render(
      <MentionsProvider
        config={{search, onOpen: (mention) => { opened = mention.id; }}}
      >
        <MentionRenderer mention={payload} />
      </MentionsProvider>,
    );
    screen.getByRole('button', {name: 'Finance Reviewer'}).click();
    expect(opened).toBe('u-17');
  });
});
