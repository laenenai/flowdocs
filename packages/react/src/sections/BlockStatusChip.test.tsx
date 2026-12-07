// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  BlockStatusChip,
  type BlockStatusChipProps,
} from './BlockStatusChip';

afterEach(cleanup);

function chip(overrides: Partial<BlockStatusChipProps> = {}) {
  const props: BlockStatusChipProps = {
    canMoveDown: true,
    canMoveUp: true,
    instructions: 'One row per cost centre.',
    label: 'Budget',
    notes: [],
    onMoveDown: () => undefined,
    onMoveUp: () => undefined,
    onOpenNote: () => undefined,
    ...overrides,
  };
  return <BlockStatusChip {...props} />;
}

function trigger(name: RegExp): HTMLElement {
  return screen.getByRole('button', {name});
}

describe('BlockStatusChip', () => {
  it('renders nothing without instructions or notes', () => {
    const {container} = render(chip({instructions: null, notes: []}));
    expect(container.querySelector('.lce-block-status')).toBeNull();
  });

  it('shows only the count when the block has notes but no instructions', () => {
    render(
      chip({
        instructions: null,
        notes: [{id: 't1', author: 'Finance Reviewer', body: 'Is this multi-year?'}],
      }),
    );
    const button = trigger(/Budget: 1 open note/);
    expect(button.textContent).toContain('1');
    expect(button.textContent).not.toContain('i');
  });

  it('opens instructions and notes, then returns focus on Escape', () => {
    render(
      chip({
        notes: [
          {id: 't1', author: 'Finance Reviewer', body: 'Is this multi-year?'},
          {id: 't2', author: 'Legal Counsel', body: 'Confirm FX exposure.'},
        ],
      }),
    );

    const button = trigger(/Budget: instructions, 2 open notes/);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('One row per cost centre.')).toBeTruthy();
    expect(screen.getByText('Is this multi-year?')).toBeTruthy();
    expect(screen.getByText('Finance Reviewer')).toBeTruthy();

    fireEvent.keyDown(document, {key: 'Escape'});
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(button);
  });

  it('opens the note thread and closes the popover', () => {
    const onOpenNote = vi.fn();
    render(
      chip({
        instructions: null,
        notes: [{id: 't1', author: 'Finance Reviewer', body: 'Is this multi-year?'}],
        onOpenNote,
      }),
    );

    const button = trigger(/Budget: 1 open note/);
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', {name: /Is this multi-year/}));
    expect(onOpenNote).toHaveBeenCalledWith('t1');
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('disables move actions the caller cannot perform', () => {
    render(chip({canMoveDown: true, canMoveUp: false}));
    fireEvent.click(trigger(/Budget/));
    expect(
      (screen.getByRole('button', {name: 'Move up'}) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('button', {name: 'Move down'}) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it('runs the move actions it advertises', () => {
    const onMoveUp = vi.fn();
    const onMoveDown = vi.fn();
    render(chip({onMoveDown, onMoveUp}));
    fireEvent.click(trigger(/Budget/));
    fireEvent.click(screen.getByRole('button', {name: 'Move up'}));
    fireEvent.click(trigger(/Budget/));
    fireEvent.click(screen.getByRole('button', {name: 'Move down'}));
    expect(onMoveUp).toHaveBeenCalledTimes(1);
    expect(onMoveDown).toHaveBeenCalledTimes(1);
  });
});
