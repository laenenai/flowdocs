// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {LinkEditorPopover} from './LinkEditor';

afterEach(cleanup);

const anchor = {height: 18, left: 120, top: 80, width: 90};

function popover(overrides: Partial<Parameters<typeof LinkEditorPopover>[0]> = {}) {
  return (
    <LinkEditorPopover
      anchor={anchor}
      initialUrl=""
      onApply={() => undefined}
      onClose={() => undefined}
      {...overrides}
    />
  );
}

describe('LinkEditorPopover', () => {
  it('applies the current URL on Enter and adds a protocol', () => {
    const onApply = vi.fn();
    render(popover({onApply}));
    const input = screen.getByLabelText('Link URL');
    fireEvent.change(input, {target: {value: 'example.com'}});
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(onApply).toHaveBeenCalledWith('https://example.com');
  });

  it('shows the stored URL and removes it', () => {
    const onRemove = vi.fn();
    render(popover({initialUrl: 'https://example.com', onRemove}));
    expect((screen.getByLabelText('Link URL') as HTMLInputElement).value).toBe(
      'https://example.com',
    );
    fireEvent.click(screen.getByRole('button', {name: 'Remove'}));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape and on an outside click', () => {
    const onClose = vi.fn();
    render(popover({onClose}));
    fireEvent.keyDown(document, {key: 'Escape'});
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('does not apply an empty URL', () => {
    const onApply = vi.fn();
    render(popover({onApply}));
    fireEvent.submit(
      screen.getByLabelText('Link URL').closest('form') as HTMLFormElement,
    );
    expect(onApply).not.toHaveBeenCalled();
  });
});
