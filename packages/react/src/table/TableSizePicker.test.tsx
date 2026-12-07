// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {TableSizePicker} from './TableSizePicker';

afterEach(cleanup);

function picker(overrides: Partial<Parameters<typeof TableSizePicker>[0]> = {}) {
  return (
    <TableSizePicker
      anchor={{left: 100, top: 100}}
      onClose={() => undefined}
      onSelect={() => undefined}
      {...overrides}
    />
  );
}

describe('TableSizePicker', () => {
  it('moves the highlight with the arrow keys and inserts on Enter', () => {
    const onSelect = vi.fn();
    render(picker({onSelect}));
    const dialog = screen.getByRole('dialog', {name: 'Table size'});
    expect(dialog.textContent).toContain('3 × 3');
    fireEvent.keyDown(dialog, {key: 'ArrowRight'});
    fireEvent.keyDown(dialog, {key: 'ArrowDown'});
    expect(dialog.textContent).toContain('4 × 4');
    fireEvent.keyDown(dialog, {key: 'Enter'});
    expect(onSelect).toHaveBeenCalledWith(4, 4);
  });

  it('selects the hovered cell with the pointer', () => {
    const onSelect = vi.fn();
    render(picker({onSelect}));
    const cell = screen.getByRole('gridcell', {name: '2 by 4'});
    fireEvent.mouseEnter(cell);
    fireEvent.click(cell);
    expect(onSelect).toHaveBeenCalledWith(2, 4);
  });

  it('inserts a custom size within bounds', () => {
    const onSelect = vi.fn();
    render(picker({onSelect}));
    fireEvent.change(screen.getByLabelText('Rows'), {target: {value: '12'}});
    fireEvent.change(screen.getByLabelText('Columns'), {target: {value: '4'}});
    fireEvent.click(screen.getByRole('button', {name: 'Insert'}));
    expect(onSelect).toHaveBeenCalledWith(12, 4);
  });

  it('refuses a custom size above the bound', () => {
    const onSelect = vi.fn();
    render(picker({onSelect}));
    fireEvent.change(screen.getByLabelText('Rows'), {target: {value: '999'}});
    expect(
      (screen.getByRole('button', {name: 'Insert'}) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', {name: 'Insert'}));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('closes on Escape and outside pointer down', () => {
    const onClose = vi.fn();
    render(picker({onClose}));
    fireEvent.keyDown(screen.getByRole('dialog'), {key: 'Escape'});
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('clamps movement at the grid edges', () => {
    render(picker());
    const dialog = screen.getByRole('dialog');
    for (let index = 0; index < 10; index += 1) {
      fireEvent.keyDown(dialog, {key: 'ArrowLeft'});
      fireEvent.keyDown(dialog, {key: 'ArrowUp'});
    }
    expect(dialog.textContent).toContain('1 × 1');
    for (let index = 0; index < 10; index += 1) {
      fireEvent.keyDown(dialog, {key: 'ArrowRight'});
      fireEvent.keyDown(dialog, {key: 'ArrowDown'});
    }
    expect(dialog.textContent).toContain('6 × 6');
  });
});
