// @vitest-environment jsdom
import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it} from 'vitest';

import {InfoPopover} from './InfoPopover';

function regionFor(button: HTMLElement): HTMLElement {
  const id = button.getAttribute('aria-controls');
  const region = id === null ? null : document.getElementById(id);
  if (region === null) {
    throw new Error('Expected the trigger to control a region.');
  }
  return region;
}

describe('InfoPopover', () => {
  it('expands, names the instructions, and returns focus on Escape', () => {
    render(
      <InfoPopover
        label="Budget"
        instructions="One row per cost centre."
      />,
    );

    const button = screen.getByRole('button', {name: 'About Budget'});
    const region = regionFor(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(region.hidden).toBe(true);
    expect(region.getAttribute('aria-label')).toBe('Budget instructions');

    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(region.hidden).toBe(false);
    expect(region.textContent).toContain('One row per cost centre.');
    expect(document.activeElement).toBe(region);

    fireEvent.keyDown(document, {key: 'Escape'});
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(region.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it('closes on an outside click without stealing focus', () => {
    render(
      <InfoPopover label="Legal" instructions="State the governing law." />,
    );

    const button = screen.getByRole('button', {name: 'About Legal'});
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');

    fireEvent.mouseDown(document.body);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('renders nothing when there are no instructions', () => {
    const {container} = render(
      <InfoPopover label="Optional" instructions="   " />,
    );
    expect(container.innerHTML).toBe('');
  });
});
