// @vitest-environment jsdom
import {cleanup, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {BlockMenu} from './BlockMenu';

afterEach(cleanup);

function renderMenu(mode: 'insert' | 'turn-into'): void {
  render(
    <BlockMenu
      anchor={{left: 0, top: 0}}
      includeImage
      mode={mode}
      onClose={vi.fn()}
      onSelect={vi.fn()}
    />,
  );
}

describe('BlockMenu image item', () => {
  it('stays out of the toolbar turn-into menu', () => {
    renderMenu('turn-into');

    expect(screen.getByRole('menu', {name: 'Turn into'})).not.toBeNull();
    expect(screen.queryByRole('menuitem', {name: 'Image'})).toBeNull();
  });
});
