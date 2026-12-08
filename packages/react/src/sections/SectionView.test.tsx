// @vitest-environment jsdom
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {ContentEditable} from '@lexical/react/LexicalContentEditable';
import {LexicalComposer} from '@lexical/react/LexicalComposer';
import {LexicalErrorBoundary} from '@lexical/react/LexicalErrorBoundary';
import {RichTextPlugin} from '@lexical/react/LexicalRichTextPlugin';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $setSelection,
  type LexicalEditor,
} from 'lexical';
import {useEffect, useState, type JSX} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {OutlinePanel} from './OutlinePanel';
import {SectionPolicyPlugin} from './SectionPolicyPlugin';
import {SectionNode, $createSectionNode} from './SectionNode';
import {SectionViewProvider} from './SectionViewContext';
import type {SectionPolicyMap} from './policy';

const sections: SectionPolicyMap = {
  finance: {
    capabilities: {comment: true, read: true, review: false, write: false},
    canUnlock: false,
    instructions: null,
    key: 'finance',
    label: 'Finance',
    requiredMet: 1,
    requiredTotal: 2,
  },
  legal: {
    capabilities: {comment: true, read: true, review: true, write: false},
    canUnlock: false,
    instructions: null,
    key: 'legal',
    label: 'Legal',
    requiredMet: 0,
    requiredTotal: 1,
  },
};

let capturedEditor: LexicalEditor | null = null;

function CaptureEditor(): null {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    capturedEditor = editor;
  }, [editor]);
  return null;
}

function appendSection(
  key: string,
  label: string,
  texts: string[],
): void {
  const section = $createSectionNode({label, sectionKey: key});
  for (const text of texts) {
    const paragraph = $createParagraphNode();
    paragraph.append($createTextNode(text));
    section.append(paragraph);
  }
  $getRoot().append(section);
}

function SectionEditor({
  editorSections = sections,
  readOnly = false,
}: {
  editorSections?: SectionPolicyMap;
  readOnly?: boolean;
}): JSX.Element {
  const [outlineOpen, setOutlineOpen] = useState(false);

  return (
    <LexicalComposer
      initialConfig={{
        namespace: 'lce-section-view-test',
        nodes: [SectionNode],
        onError: (error: Error) => {
          throw error;
        },
        theme: {},
        editorState: () => {
          $getRoot().clear();
          appendSection('finance', 'Finance', ['Budget', 'Assumptions']);
          appendSection('legal', 'Legal', ['Legal body']);
          const firstRootChild = $getRoot().getFirstChild();
          const first = $isElementNode(firstRootChild)
            ? firstRootChild.getFirstChild()
            : null;
          const text =
            first !== null && $isElementNode(first)
              ? first.getFirstDescendant()
              : null;
          if (text !== null && text !== undefined) {
            const selection = $createRangeSelection();
            selection.anchor.set(text.getKey(), 0, 'text');
            selection.focus.set(text.getKey(), 0, 'text');
            $setSelection(selection);
          }
        },
      }}
    >
      <SectionViewProvider readOnly={readOnly}>
        <CaptureEditor />
        <button
          aria-expanded={outlineOpen}
          onClick={() => setOutlineOpen((open) => !open)}
          type="button"
        >
          Outline
        </button>
        <RichTextPlugin
          contentEditable={<ContentEditable aria-label="Section content" />}
          placeholder={null}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <SectionPolicyPlugin sections={editorSections} />
        {outlineOpen ? (
          <OutlinePanel
            onClose={() => setOutlineOpen(false)}
            readOnly={readOnly}
            sections={editorSections}
          />
        ) : null}
      </SectionViewProvider>
    </LexicalComposer>
  );
}

function sectionElement(key: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(
    `.lce-section[data-section-key="${key}"]`,
  );
  if (element === null) {
    throw new Error(`Missing section ${key}`);
  }
  return element;
}

function selectionAnchorText(): string | null {
  if (capturedEditor === null) {
    return null;
  }
  return capturedEditor.getEditorState().read(() => {
    const selection = $getSelection();
    return $isRangeSelection(selection)
      ? selection.anchor.getNode().getTextContent()
      : null;
  });
}

let scrollIntoView: ReturnType<typeof vi.fn>;

beforeEach(() => {
  capturedEditor = null;
  scrollIntoView = vi.fn();
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: scrollIntoView,
    writable: true,
  });
  // jsdom has no layout; Lexical asks the caret range for its client rect
  // when it restores the DOM selection after a focus.
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  delete (Element.prototype as unknown as {scrollIntoView?: unknown})
    .scrollIntoView;
  delete (Range.prototype as unknown as {getBoundingClientRect?: unknown})
    .getBoundingClientRect;
});

describe('section folding', () => {
  it('folds the body, inerts it, and updates the compact summary', async () => {
    render(<SectionEditor />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    const before = capturedEditor!.getEditorState().toJSON();

    fireEvent.click(
      screen.getByRole('button', {name: 'Collapse Finance'}),
    );

    const finance = sectionElement('finance');
    const content = finance.querySelector<HTMLElement>(
      '[data-section-content]',
    );
    await waitFor(() => expect(content?.hidden).toBe(true));
    expect(content?.getAttribute('inert')).toBe('');
    expect(content?.getAttribute('aria-hidden')).toBe('true');

    const toggle = screen.getByRole('button', {name: 'Expand Finance'});
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // Both glyphs are created with the DOM; CSS reveals the folded one.
    expect(
      toggle.querySelector('.lce-section-fold-glyph--expanded')?.textContent,
    ).toBe('▾');
    expect(
      toggle.querySelector('.lce-section-fold-glyph--collapsed')?.textContent,
    ).toBe('▸');
    expect(
      finance
        .querySelector('[data-section-block-count]')
        ?.getAttribute('data-block-count'),
    ).toBe('2 blocks');
    expect(
      finance
        .querySelector('[data-section-summary]')
        ?.getAttribute('data-summary'),
    ).toBe('1/2 required · Read-only');

    // The caret was in Finance, so folding moved it to the next section.
    await waitFor(() =>
      expect(selectionAnchorText()).toBe('Legal body'),
    );

    fireEvent.click(toggle);
    await waitFor(() => expect(content?.hidden).toBe(false));
    expect(content?.hasAttribute('inert')).toBe(false);
    expect(content?.getAttribute('aria-hidden')).toBeNull();

    // Folding is view-only: neither the document JSON nor its blocks change.
    expect(capturedEditor!.getEditorState().toJSON()).toEqual(before);
  });
});

describe('section outline', () => {
  it('lists sections, highlights the caret section, navigates, and closes on Escape', async () => {
    render(<SectionEditor />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());

    const outlineButton = screen.getByRole('button', {name: 'Outline'});
    expect(outlineButton.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(outlineButton);

    const panel = screen.getByLabelText('Document outline');
    expect(panel).not.toBeNull();
    expect(outlineButton.getAttribute('aria-expanded')).toBe('true');

    const entries = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('.lce-outline-entry'),
    );
    expect(entries.map((entry) => entry.textContent)).toEqual([
      'Finance2 blocks · 1/2 required',
      'Legal1 block · 0/1 required',
    ]);
    expect(entries[0]?.getAttribute('aria-current')).toBe('location');

    // The row control folds without leaving the panel.
    fireEvent.click(
      within(panel).getByRole('button', {name: 'Collapse Finance'}),
    );
    await waitFor(() =>
      expect(
        sectionElement('finance').querySelector<HTMLElement>(
          '[data-section-content]',
        )?.hidden,
      ).toBe(true),
    );
    fireEvent.click(
      within(panel).getByRole('button', {name: 'Expand Finance'}),
    );
    await waitFor(() =>
      expect(
        sectionElement('finance').querySelector<HTMLElement>(
          '[data-section-content]',
        )?.hidden,
      ).toBe(false),
    );

    fireEvent.click(entries[1]!);
    await waitFor(() => expect(selectionAnchorText()).toBe('Legal body'));
    expect(scrollIntoView).toHaveBeenCalled();

    fireEvent.keyDown(document, {key: 'Escape'});
    await waitFor(() =>
      expect(screen.queryByLabelText('Document outline')).toBeNull(),
    );
    expect(outlineButton.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps folding and navigation available in read-only mode', async () => {
    render(<SectionEditor readOnly />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());

    fireEvent.click(
      screen.getByRole('button', {name: 'Collapse Legal'}),
    );
    const legal = sectionElement('legal');
    await waitFor(() =>
      expect(
        legal.querySelector<HTMLElement>('[data-section-content]')?.hidden,
      ).toBe(true),
    );

    fireEvent.click(screen.getByRole('button', {name: 'Outline'}));
    const panel = screen.getByLabelText('Document outline');
    fireEvent.click(
      panel.querySelectorAll<HTMLButtonElement>('.lce-outline-entry')[1]!,
    );

    await waitFor(() =>
      expect(
        sectionElement('legal').querySelector<HTMLElement>(
          '[data-section-content]',
        )?.hidden,
      ).toBe(false),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        sectionElement('legal').querySelector('.lce-section-header'),
      ),
    );
    expect(scrollIntoView).toHaveBeenCalled();
  });
});
