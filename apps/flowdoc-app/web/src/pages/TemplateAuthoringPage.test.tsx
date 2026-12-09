// @vitest-environment jsdom
import {render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createClient: vi.fn((_options?: unknown) => ({marker: true})),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}));

vi.mock('flowdoc-template-authoring', () => ({
  TemplateAuthoring: () => <div data-testid="authoring" />,
  createHttpTemplateAuthoringClient: (...args: unknown[]) => mocks.createClient(...args),
}));

afterEach(() => {
  vi.clearAllMocks();
});

describe('TemplateAuthoringPage', () => {
  // The page creates its client at module scope, and vitest 5 only records
  // mock calls made after the test phase begins, so the page module must be
  // imported here rather than at the top of the file.
  it('uses the same-origin BFF client', async () => {
    const {TemplateAuthoringPage} = await import('./TemplateAuthoringPage');
    render(<MemoryRouter><TemplateAuthoringPage /></MemoryRouter>);
    expect(mocks.createClient).toHaveBeenCalledWith({credentials: 'same-origin'});
    expect(screen.getByTestId('authoring')).toBeTruthy();
    const main = screen.getByRole('main');
    expect(main.className).toBe('page page-authoring');
    expect(main.contains(screen.getByTestId('authoring'))).toBe(true);
  });
});
