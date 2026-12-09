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

import {setApiAccessToken} from '../api';

afterEach(() => {
  setApiAccessToken(null);
});

describe('TemplateAuthoringPage', () => {
  // The page creates its client at module scope, and vitest 5 only records
  // mock calls made after the test phase begins, so the page module must be
  // imported here rather than at the top of the file.
  it('reads the bearer token lazily and omits the header for a null token', async () => {
    const {TemplateAuthoringPage} = await import('./TemplateAuthoringPage');
    setApiAccessToken('test-token');
    render(<MemoryRouter><TemplateAuthoringPage /></MemoryRouter>);
    expect(mocks.createClient).toHaveBeenCalledWith(expect.objectContaining({
      headers: expect.any(Function),
    }));
    const options = mocks.createClient.mock.calls[0]?.[0] as {headers: () => Record<string, string>};
    expect(options.headers()).toEqual({Authorization: 'Bearer test-token'});
    setApiAccessToken(null);
    expect(options.headers()).toEqual({});
    expect(screen.getByTestId('authoring')).toBeTruthy();
  });
});
