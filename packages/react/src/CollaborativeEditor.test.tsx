// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Awareness} from 'y-protocols/awareness';
import * as Y from 'yjs';

import {CollaborativeEditor} from './CollaborativeEditor';
import {useCollaborationSession, type CollaborationSession} from './useCollaborationSession';

vi.mock('@lexical/react/LexicalCollaborationPlugin', () => ({
  CollaborationPluginV2__EXPERIMENTAL: () => null,
}));
vi.mock('./useCollaborationSession', () => ({
  useCollaborationSession: vi.fn(),
}));

const policyCapture = vi.hoisted(() => ({
  props: null as null | {sections?: unknown; blocks?: unknown},
}));

vi.mock('./sections/SectionPolicyPlugin', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./sections/SectionPolicyPlugin')>();
  return {
    ...actual,
    SectionPolicyPlugin: (
      props: Parameters<typeof actual.SectionPolicyPlugin>[0],
    ) => {
      policyCapture.props = props;
      return actual.SectionPolicyPlugin(props);
    },
  };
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

beforeEach(() => {
  policyCapture.props = null;
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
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

function surface(): HTMLElement | null {
  return document.querySelector('.lce-content');
}

function editor(readOnly: boolean) {
  return <CollaborativeEditor
    collabUrl="ws://collab.test"
    documentId="doc-read-only"
    readOnly={readOnly}
    placeholder="Document"
    user={{id: 'actor', name: 'Actor', color: '#000000'}}
  />;
}

describe('CollaborativeEditor real editable enforcement', () => {
  it.each(['viewer', 'commenter'])('blocks local editing for a %s and hides replacement chrome', async () => {
    render(editor(true));
    await waitFor(() => expect(surface()).not.toBeNull());
    await waitFor(() => expect(surface()?.getAttribute('contenteditable')).toBe('false'));
    expect(surface()?.getAttribute('aria-readonly')).toBe('true');
    fireEvent.click(screen.getByRole('button', {name: 'Find'}));
    expect(screen.queryByRole('button', {name: 'Replace'})).toBeNull();
    expect(screen.queryByRole('button', {name: 'Replace all'})).toBeNull();
  });

  it('revokes editing in place and restores it when edit is re-granted', async () => {
    const view = render(editor(false));
    await waitFor(() => expect(surface()?.getAttribute('contenteditable')).toBe('true'));

    view.rerender(editor(true));
    await waitFor(() => expect(surface()?.getAttribute('contenteditable')).toBe('false'));
    expect(surface()?.getAttribute('aria-readonly')).toBe('true');
    fireEvent.click(screen.getByRole('button', {name: 'Find'}));
    expect(screen.queryByRole('button', {name: 'Replace'})).toBeNull();
    const retainedSurface = surface();

    view.rerender(editor(false));
    await waitFor(() => expect(surface()?.getAttribute('contenteditable')).toBe('true'));
    expect(surface()?.getAttribute('aria-readonly')).not.toBe('true');
    expect(surface()).toBe(retainedSurface);
    expect(screen.getByRole('button', {name: 'Replace'})).not.toBeNull();
    expect(screen.getByRole('button', {name: 'Replace all'})).not.toBeNull();
  });

  it('mounts the block policy plugin when only blocks are supplied', async () => {
    const blocks = {
      'block-locked': {
        blockId: 'block-locked',
        label: 'Summary',
        instructions: null,
        locked: true,
      },
    };
    render(
      <CollaborativeEditor
        collabUrl="ws://collab.test"
        documentId="doc-blocks-only"
        readOnly={false}
        placeholder="Document"
        user={{id: 'actor', name: 'Actor', color: '#000000'}}
        blocks={blocks}
      />,
    );

    await waitFor(() => expect(policyCapture.props).not.toBeNull());
    expect(policyCapture.props).toMatchObject({blocks, sections: {}});
  });
});
