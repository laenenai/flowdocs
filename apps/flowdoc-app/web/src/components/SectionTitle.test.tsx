// @vitest-environment jsdom
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SectionTitle } from './SectionTitle';

afterEach(cleanup);

type TitleProps = ComponentProps<typeof SectionTitle>;

function renderTitle(overrides: Partial<TitleProps> = {}) {
  const props: TitleProps = {
    level: 2,
    headingId: 'node-a-heading',
    label: 'Intro',
    canEdit: true,
    busy: false,
    onSave: vi.fn(async () => true),
    ...overrides,
  };
  const view = render(<SectionTitle {...props} />);
  return { ...view, props };
}

function renderTitleWithOutside(overrides: Partial<TitleProps> = {}) {
  const props: TitleProps = {
    level: 2,
    headingId: 'node-a-heading',
    label: 'Intro',
    canEdit: true,
    busy: false,
    onSave: vi.fn(async () => true),
    ...overrides,
  };
  render(
    <div>
      <SectionTitle {...props} />
      <button type="button">Outside</button>
    </div>,
  );
  return props;
}

function openEditor(label = 'Intro') {
  fireEvent.click(screen.getByRole('button', { name: `Edit title ${label}` }));
  return screen.getByLabelText('Section title') as HTMLInputElement;
}

describe('SectionTitle', () => {
  it('renders a level-2 heading and no edit control when read-only', () => {
    renderTitle({ canEdit: false });

    const heading = screen.getByRole('heading', { level: 2, name: 'Intro' });
    expect(heading.tagName).toBe('H2');
    expect(heading.className).toContain('flowdoc-section-heading');
    expect(screen.queryByRole('button', { name: /Edit title/ })).toBeNull();
  });

  it('renders a level-3 heading for deeper sections', () => {
    renderTitle({ level: 3, label: 'Details' });

    const heading = screen.getByRole('heading', { level: 3, name: 'Details' });
    expect(heading.tagName).toBe('H3');
    expect(heading.className).toContain('flowdoc-section-heading');
  });

  it('renders the wrapper with the heading id so aria-labelledby stays valid', () => {
    renderTitle();

    const wrapper = document.getElementById('node-a-heading');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.className).toContain('flowdoc-section-title');
  });

  it('shows an edit button when the reader can edit the title', () => {
    renderTitle();

    expect(screen.getByRole('button', { name: 'Edit title Intro' })).toBeTruthy();
  });

  it('opens an input labelled Section title prefilled with the label', () => {
    renderTitle();

    const input = openEditor();

    expect(input.value).toBe('Intro');
    expect(screen.queryByRole('heading', { level: 2, name: 'Intro' })).toBeNull();
  });

  it('saves the trimmed value on Enter and closes when the save succeeds', async () => {
    const { props } = renderTitle();
    const input = openEditor();

    fireEvent.change(input, { target: { value: '  Overview  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(props.onSave).toHaveBeenCalledWith('Overview'));
    await waitFor(() =>
      expect(screen.queryByLabelText('Section title')).toBeNull(),
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Intro' })).toBeTruthy();
  });

  it('cancels on Escape without calling onSave', () => {
    const { props } = renderTitle();
    const input = openEditor();

    fireEvent.change(input, { target: { value: 'Discarded' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(screen.queryByLabelText('Section title')).toBeNull();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it('rejects an empty or whitespace-only title locally and keeps the input open', () => {
    const { props } = renderTitle();
    const input = openEditor();

    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByRole('alert').textContent).toBe('Title cannot be empty');
    expect(screen.getByLabelText('Section title')).toBeTruthy();
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it('keeps the input open when the save resolves false', async () => {
    const { props } = renderTitle({ onSave: vi.fn(async () => false) });
    const input = openEditor();

    fireEvent.change(input, { target: { value: 'Overview' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(props.onSave).toHaveBeenCalledWith('Overview'));
    expect(screen.getByLabelText('Section title')).toBeTruthy();
  });

  it('saves when focus moves outside the editor', async () => {
    const props = renderTitleWithOutside();
    const input = openEditor();

    fireEvent.focusOut(input, {
      relatedTarget: screen.getByRole('button', { name: 'Outside' }),
    });

    await waitFor(() => expect(props.onSave).toHaveBeenCalledWith('Intro'));
  });

  it('does not save when focus moves to the Cancel button', () => {
    const props = renderTitleWithOutside();
    const input = openEditor();

    fireEvent.focusOut(input, {
      relatedTarget: screen.getByRole('button', { name: 'Cancel' }),
    });

    expect(props.onSave).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Section title')).toBeTruthy();
  });

  it('does not save when Cancel is clicked without a focus change (Safari)', () => {
    const props = renderTitleWithOutside();
    const input = openEditor();
    fireEvent.focus(input);

    const cancel = screen.getByRole('button', { name: 'Cancel' });
    const mouseDown = createEvent.mouseDown(cancel);
    fireEvent(cancel, mouseDown);

    // Safari does not focus buttons on click, so the input would blur with a
    // null relatedTarget and save. Cancelling the mousedown default keeps
    // focus in the input so the click can cancel instead.
    expect(mouseDown.defaultPrevented).toBe(true);
    fireEvent.click(cancel);

    expect(props.onSave).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Section title')).toBeNull();
  });
});
