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
} from '@testing-library/react';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  type LexicalEditor,
} from 'lexical';
import {useEffect, useState, type JSX} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
  FIND_CURRENT_HIGHLIGHT,
  FIND_MATCH_HIGHLIGHT,
  FindReplacePlugin,
  type FindReplacePluginProps,
} from './FindReplacePlugin';
import {FIND_MAX_MATCHES, FIND_MAX_SCAN_BYTES} from './findMatches';
import {SectionNode, $createSectionNode} from '../sections/SectionNode';
import type {
  BlockPolicyMap,
  SectionPolicyMap,
} from '../sections/policy';

let capturedEditor: LexicalEditor | null = null;

const writableSection = (key: string): SectionPolicyMap[string] => ({
  capabilities: {comment: true, read: true, review: false, write: true},
  canUnlock: false,
  instructions: null,
  key,
  label: key,
  requiredMet: 0,
  requiredTotal: 0,
});

const sections: SectionPolicyMap = {
  finance: writableSection('finance'),
  legal: {
    ...writableSection('legal'),
    capabilities: {comment: true, read: true, review: false, write: false},
  },
};

function CaptureEditor(): null {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    capturedEditor = editor;
  }, [editor]);
  return null;
}

function flatSeed(text: string): () => void {
  return () => {
    const root = $getRoot();
    root.clear();
    const paragraph = $createParagraphNode();
    paragraph.append($createTextNode(text));
    root.append(paragraph);
  };
}

function sectionSeed(): void {
  const root = $getRoot();
  root.clear();
  for (const [key, label, text] of [
    ['finance', 'Finance', 'Budget alpha'],
    ['legal', 'Legal', 'Legal alpha'],
  ] as const) {
    const section = $createSectionNode({label, sectionKey: key});
    const paragraph = $createParagraphNode();
    paragraph.append($createTextNode(text));
    section.append(paragraph);
    root.append(section);
  }
}

function Harness({
  seed,
  editorSections = {},
  blocks = {},
  readOnly = false,
  provider,
}: {
  seed: () => void;
  editorSections?: SectionPolicyMap;
  blocks?: BlockPolicyMap;
  readOnly?: boolean;
  provider?: FindReplacePluginProps['provider'];
}): JSX.Element {
  const [findOpen, setFindOpen] = useState(false);
  return (
    <LexicalComposer
      initialConfig={{
        editable: !readOnly,
        editorState: seed,
        namespace: 'lce-find-test',
        nodes: [SectionNode],
        onError: (error: Error) => {
          throw error;
        },
        theme: {},
      }}
    >
      <CaptureEditor />
      <button onClick={() => setFindOpen(true)} type="button">
        Find
      </button>
      <RichTextPlugin
        contentEditable={<ContentEditable aria-label="Document" />}
        placeholder={null}
        ErrorBoundary={LexicalErrorBoundary}
      />
      <FindReplacePlugin
        blocks={blocks}
        onClose={() => setFindOpen(false)}
        onOpen={() => setFindOpen(true)}
        open={findOpen}
        provider={provider}
        readOnly={readOnly}
        sections={editorSections}
      />
    </LexicalComposer>
  );
}

function replacementProvider(failureMessage?: string) {
  const listeners = new Set<(event: {payload: string}) => void>();
  const provider = {
    sendStateless: vi.fn((payload: string) => {
      const request = JSON.parse(payload);
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({payload: JSON.stringify({
            type: 'flowdoc.replace-all.result', operationId: request.operationId,
            ...(failureMessage === undefined
              ? {ok: true, replaced: request.edits.length, stale: 0}
              : {ok: false, message: failureMessage}),
          })});
        }
      });
    }),
    on: vi.fn((_event: string, listener: (event: {payload: string}) => void) => {
      listeners.add(listener);
    }),
    off: vi.fn((_event: string, listener: (event: {payload: string}) => void) => {
      listeners.delete(listener);
    }),
  };
  return provider;
}

function documentTexts(): string[] {
  if (capturedEditor === null) {
    return [];
  }
  return capturedEditor.getEditorState().read(() =>
    $getRoot()
      .getAllTextNodes()
      .map((node) => node.getTextContent()),
  );
}

function selectionText(): string | null {
  if (capturedEditor === null) {
    return null;
  }
  return capturedEditor.getEditorState().read(() => {
    const selection = $getSelection();
    return $isRangeSelection(selection) ? selection.getTextContent() : null;
  });
}

async function openFind(): Promise<HTMLInputElement> {
  fireEvent.click(screen.getByRole('button', {name: 'Find'}));
  return (await screen.findByLabelText('Find')) as HTMLInputElement;
}

async function search(query: string): Promise<void> {
  const input = await openFind();
  fireEvent.change(input, {target: {value: query}});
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
  delete (globalThis as {CSS?: unknown}).CSS;
  delete (globalThis as {Highlight?: unknown}).Highlight;
});

describe('find bar', () => {
  it('opens from the button, counts matches, and wraps navigation', async () => {
    render(<Harness seed={flatSeed('Alpha alpha alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());

    await search('alpha');
    await screen.findByText('1 of 3');

    fireEvent.click(screen.getByRole('button', {name: 'Next match'}));
    await screen.findByText('2 of 3');
    expect(selectionText()).toBe('alpha');

    fireEvent.click(screen.getByRole('button', {name: 'Next match'}));
    await screen.findByText('3 of 3');
    fireEvent.click(screen.getByRole('button', {name: 'Next match'}));
    await screen.findByText('1 of 3');

    fireEvent.click(screen.getByRole('button', {name: 'Previous match'}));
    await screen.findByText('3 of 3');
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('opens with the editor shortcut and closes with Escape', async () => {
    render(<Harness seed={flatSeed('Alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    const content = screen.getByLabelText('Document');
    content.focus();

    fireEvent.keyDown(document, {ctrlKey: true, key: 'f'});
    const input = (await screen.findByLabelText('Find')) as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(document, {key: 'Escape'});
    await waitFor(() =>
      expect(screen.queryByLabelText('Find')).toBeNull(),
    );
    expect(document.activeElement).toBe(content);
  });

  it('honours the Match case toggle', async () => {
    render(<Harness seed={flatSeed('Alpha alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('Alpha');
    await screen.findByText('1 of 2');

    fireEvent.click(screen.getByRole('button', {name: 'Match case'}));
    await waitFor(() =>
      expect(screen.getByText('1 of 1')).toBeTruthy(),
    );
  });

  it('disables navigation when there are no matches', async () => {
    render(<Harness seed={flatSeed('Alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('missing');
    await screen.findByText('0 of 0');
    expect(
      (screen.getByRole('button', {name: 'Next match'}) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        screen.getByRole('button', {
          name: 'Previous match',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
});

describe('find and replace', () => {
  it('replaces the current match, then all remaining matches', async () => {
    render(<Harness seed={flatSeed('Alpha alpha alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('alpha');
    await screen.findByText('1 of 3');
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'Beta'},
    });
    fireEvent.click(screen.getByRole('button', {name: 'Replace'}));

    await waitFor(() =>
      expect(documentTexts()).toEqual(['Beta alpha alpha']),
    );
    await screen.findByText('Replaced 1');
    await screen.findByText('1 of 2');

    fireEvent.click(screen.getByRole('button', {name: 'Replace all'}));
    await waitFor(() =>
      expect(documentTexts()).toEqual(['Beta Beta Beta']),
    );
    await screen.findByText('Replaced 2');
  });

  it('does not write with an empty search or replacement', async () => {
    render(<Harness seed={flatSeed('Alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('');
    expect(
      (screen.getByRole('button', {name: 'Replace all'}) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    await search('alpha');
    await screen.findByText('1 of 1');
    fireEvent.click(screen.getByRole('button', {name: 'Replace all'}));
    expect(documentTexts()).toEqual(['Alpha']);
  });

  it('keeps read-only editors searchable but hides replacement', async () => {
    render(<Harness readOnly seed={flatSeed('Alpha alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('alpha');
    await screen.findByText('1 of 2');
    fireEvent.click(screen.getByRole('button', {name: 'Next match'}));
    await screen.findByText('2 of 2');

    expect(screen.queryByLabelText('Replace with')).toBeNull();
    expect(screen.queryByRole('button', {name: 'Replace all'})).toBeNull();
    expect(screen.getByText(/Read-only/)).toBeTruthy();
  });

  it('skips matches in read-only sections', async () => {
    render(
      <Harness editorSections={sections} seed={sectionSeed} />,
    );
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('alpha');
    await screen.findByText('1 of 2');
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'beta'},
    });
    fireEvent.click(screen.getByRole('button', {name: 'Replace all'}));

    await screen.findByText('Replaced 1 · 1 skipped (locked/read-only)');
    expect(documentTexts()).toEqual(['Budget beta', 'Legal alpha']);
  });

  it('sends replacements to the collaboration handler instead of mutating locally', async () => {
    const provider = replacementProvider();
    render(<Harness provider={provider} seed={flatSeed('Alpha alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('alpha');
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'beta'},
    });
    fireEvent.click(screen.getByRole('button', {name: 'Replace all'}));

    await waitFor(() => expect(provider.sendStateless).toHaveBeenCalledOnce());
    const request = JSON.parse(provider.sendStateless.mock.calls[0]![0]);
    expect(request).toMatchObject({type: 'flowdoc.replace-all'});
    expect(request.edits).toHaveLength(2);
    await screen.findByText('Replaced 2');
    expect(documentTexts()).toEqual(['Alpha alpha']);
  });

  it.each(['Replace', 'Replace all'])('maps collaboration failure details to closed actionable copy for %s', async (buttonName) => {
    const provider = replacementProvider('Private server response with a document id');
    render(<Harness provider={provider} seed={flatSeed('Alpha alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('alpha');
    await screen.findByText('1 of 2');
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'beta'},
    });
    fireEvent.click(screen.getByRole('button', {name: buttonName}));

    await waitFor(() => expect(document.body.textContent).toContain('Replacement failed; reload and try again.'));
    expect(document.body.textContent).not.toContain('Private server response');
    expect(document.body.textContent).not.toContain('document id');
  });

  it('aborts an over-limit replacement before transport or local mutation', async () => {
    const provider = replacementProvider();
    render(<Harness provider={provider} seed={flatSeed('Alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('alpha');
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'x'.repeat(65_537)},
    });
    fireEvent.click(screen.getByRole('button', {name: 'Replace all'}));

    await screen.findByText('Replacement payload exceeds 64 KiB');
    expect(provider.sendStateless).not.toHaveBeenCalled();
    expect(documentTexts()).toEqual(['Alpha']);
  });

  it('disables Replace on an ineligible match', async () => {
    render(
      <Harness editorSections={sections} seed={sectionSeed} />,
    );
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    fireEvent.change(await openFind(), {target: {value: 'alpha'}});
    await screen.findByText('1 of 2');

    // Navigate to the second match, which lives in the read-only Legal
    // section.
    fireEvent.click(screen.getByRole('button', {name: 'Next match'}));
    await screen.findByText('2 of 2');
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'beta'},
    });
    expect(
      (screen.getByRole('button', {name: 'Replace'}) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(documentTexts()).toEqual(['Budget alpha', 'Legal alpha']);
  });
});

describe('find limits in the plugin', () => {
  it('surfaces the scan limit and refuses to replace an over-sized document', async () => {
    const provider = replacementProvider();
    const text = 'a'.repeat(FIND_MAX_SCAN_BYTES + 1);
    render(<Harness provider={provider} seed={flatSeed(text)} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('a');

    await screen.findByText(/2 MiB limit/);
    expect(screen.getByText('0 of 0')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'b'},
    });
    const replaceAll = screen.getByRole('button', {
      name: 'Replace all',
    }) as HTMLButtonElement;
    const replace = screen.getByRole('button', {
      name: 'Replace',
    }) as HTMLButtonElement;
    expect(replaceAll.disabled).toBe(true);
    expect(replace.disabled).toBe(true);
    fireEvent.click(replaceAll);

    expect(provider.sendStateless).not.toHaveBeenCalled();
    expect(documentTexts()).toEqual([text]);
  });

  it('scans exactly 2 MiB and still replaces', async () => {
    const text = `${'a'.repeat(FIND_MAX_SCAN_BYTES - 1)}z`;
    render(<Harness seed={flatSeed(text)} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('z');

    await screen.findByText('1 of 1');
    expect(screen.queryByText(/2 MiB limit/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'y'},
    });
    const replaceAll = screen.getByRole('button', {
      name: 'Replace all',
    }) as HTMLButtonElement;
    expect(replaceAll.disabled).toBe(false);
    fireEvent.click(replaceAll);

    await waitFor(() =>
      expect(documentTexts()).toEqual([
        `${'a'.repeat(FIND_MAX_SCAN_BYTES - 1)}y`,
      ]),
    );
  });

  it('truncates at 2,000 and refuses to stage replacements', async () => {
    const provider = replacementProvider();
    const text = 'a'.repeat(FIND_MAX_MATCHES + 1);
    render(<Harness provider={provider} seed={flatSeed(text)} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('a');

    await screen.findByText(`1 of ${FIND_MAX_MATCHES}+`);
    await screen.findByText(/first 2,000 matches/);
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'b'},
    });
    const replaceAll = screen.getByRole('button', {
      name: 'Replace all',
    }) as HTMLButtonElement;
    const replace = screen.getByRole('button', {
      name: 'Replace',
    }) as HTMLButtonElement;
    expect(replaceAll.disabled).toBe(true);
    expect(replace.disabled).toBe(true);
    fireEvent.click(replaceAll);

    expect(provider.sendStateless).not.toHaveBeenCalled();
    expect(documentTexts()).toEqual([text]);
  });

  it('allows Replace all at exactly 2,000 matches', async () => {
    const text = 'a'.repeat(FIND_MAX_MATCHES);
    render(<Harness seed={flatSeed(text)} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('a');

    await screen.findByText(`1 of ${FIND_MAX_MATCHES}`);
    expect(screen.queryByText(/first 2,000 matches/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Replace with'), {
      target: {value: 'b'},
    });
    const replaceAll = screen.getByRole('button', {
      name: 'Replace all',
    }) as HTMLButtonElement;
    expect(replaceAll.disabled).toBe(false);
    fireEvent.click(replaceAll);

    await waitFor(() =>
      expect(documentTexts()).toEqual(['b'.repeat(FIND_MAX_MATCHES)]),
    );
    await screen.findByText(`Replaced ${FIND_MAX_MATCHES}`);
  });
});

describe('highlighting', () => {
  it('uses the CSS Custom Highlight API when available', async () => {
    const registry = {
      delete: vi.fn(),
      set: vi.fn(),
    };
    class FakeHighlight {
      ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    Object.defineProperty(globalThis, 'CSS', {
      configurable: true,
      value: {highlights: registry},
    });
    Object.defineProperty(globalThis, 'Highlight', {
      configurable: true,
      value: FakeHighlight,
    });

    render(<Harness seed={flatSeed('Alpha alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('alpha');
    await screen.findByText('1 of 2');

    await waitFor(() =>
      expect(registry.set).toHaveBeenCalledWith(
        FIND_MATCH_HIGHLIGHT,
        expect.any(FakeHighlight),
      ),
    );
    expect(registry.set).toHaveBeenCalledWith(
      FIND_CURRENT_HIGHLIGHT,
      expect.any(FakeHighlight),
    );
    const first = registry.set.mock.calls.find(
      ([name]) => name === FIND_MATCH_HIGHLIGHT,
    )?.[1] as FakeHighlight;
    expect(first.ranges).toHaveLength(2);
  });

  it('falls back to selecting the current match without crashing', async () => {
    render(<Harness seed={flatSeed('Alpha alpha')} />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());
    await search('alpha');
    await screen.findByText('1 of 2');
    fireEvent.click(screen.getByRole('button', {name: 'Next match'}));
    await screen.findByText('2 of 2');
    expect(selectionText()).toBe('alpha');
  });
});
