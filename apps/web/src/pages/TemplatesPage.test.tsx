// @vitest-environment jsdom
import {cleanup, render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  listBuckets: vi.fn(() => Promise.resolve([{name: 'default'}])),
  listTemplates: vi.fn(() => Promise.resolve([])),
}));

import {TemplatesPage} from './TemplatesPage';

afterEach(() => {
  cleanup();
});

describe('TemplatesPage', () => {
  it('links to the template authoring page', async () => {
    render(
      <MemoryRouter initialEntries={['/templates']}>
        <TemplatesPage />
      </MemoryRouter>,
    );
    const link = await screen.findByRole('link', {name: 'New template'});
    expect(link.getAttribute('href')).toBe('/templates/new');
  });
});
