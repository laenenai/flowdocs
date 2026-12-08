// @vitest-environment jsdom
import {cleanup, render} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';

const fakeEditor = vi.hoisted(() => ({
  setEditable: vi.fn(),
}));

vi.mock('@lexical/react/LexicalComposerContext', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@lexical/react/LexicalComposerContext')>();
  return {
    ...actual,
    useLexicalComposerContext: () =>
      [fakeEditor, {getTheme: () => undefined}] as const,
  };
});

import {EditablePlugin} from './EditablePlugin';

describe('EditablePlugin', () => {
  afterEach(() => {
    cleanup();
    fakeEditor.setEditable.mockClear();
  });

  it('makes the editor read-only on mount when readOnly is true', () => {
    render(<EditablePlugin readOnly={true} />);

    expect(fakeEditor.setEditable).toHaveBeenCalledTimes(1);
    expect(fakeEditor.setEditable).toHaveBeenCalledWith(false);
  });

  it('makes the editor editable on mount when readOnly is false', () => {
    render(<EditablePlugin readOnly={false} />);

    expect(fakeEditor.setEditable).toHaveBeenCalledTimes(1);
    expect(fakeEditor.setEditable).toHaveBeenCalledWith(true);
  });

  it('re-applies editability whenever the readOnly prop changes', () => {
    const view = render(<EditablePlugin readOnly={false} />);
    expect(fakeEditor.setEditable).toHaveBeenCalledWith(true);

    view.rerender(<EditablePlugin readOnly={true} />);
    expect(fakeEditor.setEditable).toHaveBeenLastCalledWith(false);

    view.rerender(<EditablePlugin readOnly={false} />);
    expect(fakeEditor.setEditable).toHaveBeenLastCalledWith(true);

    // One call per render: mount plus both prop changes.
    expect(fakeEditor.setEditable).toHaveBeenCalledTimes(3);
  });
});
