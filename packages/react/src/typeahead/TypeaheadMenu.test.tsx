// @vitest-environment jsdom
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {TypeaheadMenu} from './TypeaheadMenu';

afterEach(cleanup);

const items = [
  {id: 'table', label: 'Table', hint: '3×3'},
  {id: 'date', label: 'Insert date', hint: 'Host command'},
];

function menu(overrides: Partial<Parameters<typeof TypeaheadMenu>[0]> = {}) {
  return (
    <TypeaheadMenu
      items={items}
      onHighlight={() => undefined}
      onSelect={() => undefined}
      selectedIndex={0}
      {...overrides}
    />
  );
}

describe('TypeaheadMenu', () => {
  it('renders one option per item and marks the selected one', () => {
    render(menu());
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options[0]?.getAttribute('aria-selected')).toBe('true');
    expect(options[1]?.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByText('Table')).toBeTruthy();
    expect(screen.getByText('3×3')).toBeTruthy();
  });

  it('selects and highlights by index without taking pointer focus', () => {
    const onSelect = vi.fn();
    const onHighlight = vi.fn();
    render(menu({onHighlight, onSelect}));
    const option = screen.getByText('Insert date').closest('[role="option"]');
    if (option === null) {
      throw new Error('option missing');
    }

    fireEvent.mouseEnter(option);
    expect(onHighlight).toHaveBeenCalledWith(1);

    const down = createEvent.mouseDown(option);
    fireEvent(option, down);
    expect(down.defaultPrevented).toBe(true);

    fireEvent.click(option);
    expect(onSelect).toHaveBeenCalledWith(1);
  });

  it('shows a friendly empty state', () => {
    render(menu({items: [], emptyLabel: 'No people found'}));
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('No people found')).toBeTruthy();
  });

  it('shows a progress row while loading an empty list', () => {
    render(menu({items: [], loading: true}));
    expect(screen.getByRole('status').textContent).toContain('Searching');
  });
});
