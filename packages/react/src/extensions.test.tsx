// @vitest-environment jsdom
// Lexical 0.54 supports nested extension dependencies: LexicalBuilder adds
// each dependency recursively and merges nodes, themes, and namespaces from
// the whole tree, so composing a root extension over
// `collaborativeEditorExtension` is the supported path. The brief's fallback
// (`editorExtension` replacement prop) was not needed.
import {cleanup, render, waitFor} from '@testing-library/react';
import {
  $getRoot,
  DecoratorNode,
  defineExtension,
  type AnyLexicalExtension,
  type LexicalEditor,
} from 'lexical';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Awareness} from 'y-protocols/awareness';
import * as Y from 'yjs';

import {CollaborativeEditor} from './CollaborativeEditor';
import {
  collaborativeEditorExtension,
  composeEditorExtension,
  editorTheme,
} from './extensions';
import {
  collaborativeEditorExtension as packagedBaseExtension,
  editorTheme as packagedTheme,
} from './index';
import {
  useCollaborationSession,
  type CollaborationSession,
} from './useCollaborationSession';

vi.mock('@lexical/react/LexicalCollaborationPlugin', () => ({
  CollaborationPluginV2__EXPERIMENTAL: () => null,
}));
vi.mock('./useCollaborationSession', () => ({
  useCollaborationSession: vi.fn(),
}));

// The editor instance never leaves the component tree, so the DebugPanel
// mock (rendered whenever `debug` is on) records the real editor that the
// extension composer built. No editor behavior is replaced.
const capture = vi.hoisted(() => ({
  editor: null as LexicalEditor | null,
}));
vi.mock('./DebugPanel', () => ({
  DebugPanel: (props: {editor: LexicalEditor}) => {
    capture.editor = props.editor;
    return null;
  },
}));

class ProbeNode extends DecoratorNode<null> {
  static getType() { return 'probe'; }
  static clone(node: ProbeNode) { return new ProbeNode(node.__key); }
  createDOM() { return document.createElement('span'); }
  updateDOM() { return false; }
  decorate() { return null; }
}

const ProbeExtension = defineExtension({
  name: 'test/Probe',
  nodes: () => [ProbeNode],
});

const sessions: CollaborationSession[] = [];
const provider = {
  configuration: {websocketProvider: {status: 'connected'}},
  attach: vi.fn(),
  destroy: vi.fn(),
  off: vi.fn(),
  on: vi.fn(),
  sendStateless: vi.fn(),
};

const baseProps = {
  collabUrl: 'ws://collab.test',
  debug: true,
  documentId: 'doc-extensions',
  placeholder: 'Document',
  user: {id: 'actor', name: 'Actor', color: '#000000'},
} as const;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  capture.editor = null;
  const doc = new Y.Doc();
  const session: CollaborationSession = {
    awareness: new Awareness(doc),
    doc,
    lexicalProvider: provider as unknown as CollaborationSession['lexicalProvider'],
    provider: provider as unknown as CollaborationSession['provider'],
  };
  sessions.push(session);
  vi.mocked(useCollaborationSession).mockReturnValue({error: null, session});
});

afterEach(() => {
  cleanup();
  for (const session of sessions.splice(0)) {
    session.provider.destroy();
    session.awareness.destroy();
    session.doc.destroy();
  }
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Lexical has no public registration probe; the editor's node registration
 * map (keyed by node type) is what the composer fills from every extension's
 * `nodes` list, so it is the honest place to check registration.
 */
function editorHasNode(editor: LexicalEditor, type: string): boolean {
  const nodes = (editor as unknown as {_nodes?: Map<string, unknown>})._nodes;
  return nodes?.has(type) ?? false;
}

/** Renders the editor and returns the composed editor's Lexical instance. */
async function renderEditor(
  extensions?: readonly AnyLexicalExtension[],
): Promise<LexicalEditor> {
  render(<CollaborativeEditor {...baseProps} extensions={extensions} />);
  await waitFor(() => {
    if (capture.editor === null) {
      throw new Error('editor was not captured');
    }
  });
  const {editor} = capture;
  if (editor === null) {
    throw new Error('editor was not captured');
  }
  return editor;
}

describe('composeEditorExtension', () => {
  it('returns the base extension when the host supplies none', () => {
    expect(composeEditorExtension(undefined)).toBe(collaborativeEditorExtension);
    expect(composeEditorExtension([])).toBe(collaborativeEditorExtension);
  });

  it('composes the base bundle with host extensions', () => {
    const composed = composeEditorExtension([ProbeExtension]);
    expect(composed).not.toBe(collaborativeEditorExtension);
    expect(composed.dependencies).toContain(collaborativeEditorExtension);
    expect(composed.dependencies).toContain(ProbeExtension);
  });
});

describe('CollaborativeEditor extension injection', () => {
  it('registers host extensions without forking the editor', async () => {
    const editor = await renderEditor([ProbeExtension]);
    expect(editorHasNode(editor, 'probe')).toBe(true);
    // The base bundle keeps its own nodes alongside the host's.
    expect(editorHasNode(editor, 'host-anchor')).toBe(true);
    expect(editorHasNode(editor, 'lce-image')).toBe(true);
  });

  it('renders a node contributed by a host extension end to end', async () => {
    const editor = await renderEditor([ProbeExtension]);
    editor.update(() => {
      $getRoot().append(new ProbeNode());
    });
    // Rich-text normalization wraps the root-level decorator in a paragraph;
    // the `data-lexical-decorator` element is ProbeNode.createDOM's <span>,
    // proving the host node reconciled into the real DOM.
    await waitFor(() =>
      expect(
        document.querySelector('.lce-content span[data-lexical-decorator]'),
      ).not.toBeNull(),
    );
  });

  it('registers no host nodes when no extensions are supplied', async () => {
    const editor = await renderEditor();
    expect(editorHasNode(editor, 'probe')).toBe(false);
    expect(editorHasNode(editor, 'host-anchor')).toBe(true);
  });
});

describe('package entry exports', () => {
  it('exports the base extension and theme for hosts', () => {
    expect(packagedBaseExtension).toBe(collaborativeEditorExtension);
    expect(packagedTheme).toBe(editorTheme);
  });
});
