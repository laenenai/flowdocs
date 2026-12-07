import {$getBlockId} from '@lexical/extension';
import {
  $getRoot,
  $getSelection,
  $isNodeSelection,
  $isRangeSelection,
  type LexicalEditor,
} from 'lexical';
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type JSX,
} from 'react';
import {encodeStateAsUpdate} from 'yjs';

import type {CommentThread} from './comments/types';
import type {CollaborationSession} from './useCollaborationSession';
import {
  $blockForNode,
  sectionForNode,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from './sections/policy';
import {$walkDocumentBlocks} from './sections/walk';
import type {CollaborativeUser, EditorStatus} from './types';
import './debug-panel.css';

type DebugTab = 'overview' | 'state' | 'selection' | 'perf';

type SelectionSummary =
  | {type: 'none'}
  | {type: 'range'; anchor: string; focus: string; blockId: string | null; sectionKey: string | null}
  | {type: 'nodes'; nodes: string[]}
  | {type: 'other'; name: string};

export type DebugStats = {
  updates: number;
  lastDirtyElements: number;
  lastDirtyLeaves: number;
  latencyMs: number | null;
  blocks: number;
  topLevel: number;
  comments: number;
  unresolvedComments: number;
  yjsBytes: number;
  awareness: number;
};

export type DebugPanelProps = {
  editor: LexicalEditor;
  session: CollaborationSession;
  documentId: string;
  status: EditorStatus;
  user: CollaborativeUser;
  blocks?: BlockPolicyMap;
  sections?: SectionPolicyMap;
  threads: CommentThread[];
  readOnly: boolean;
  open: boolean;
  onClose: () => void;
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} kB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function describeSelection(editor: LexicalEditor): SelectionSummary {
  return editor.getEditorState().read(() => {
    const selection = $getSelection();
    if (selection === null) {
      return {type: 'none'};
    }
    if ($isRangeSelection(selection)) {
      const node = selection.anchor.getNode();
      const block = $blockForNode(node);
      return {
        anchor: `${selection.anchor.key}:${selection.anchor.offset}`,
        blockId: block === null ? null : $getBlockId(block),
        focus: `${selection.focus.key}:${selection.focus.offset}`,
        sectionKey: sectionForNode(node),
        type: 'range',
      };
    }
    if ($isNodeSelection(selection)) {
      return {
        nodes: selection.getNodes().map((node) => node.getKey()),
        type: 'nodes',
      };
    }
    return {type: 'other', name: selection.constructor.name};
  });
}

/**
 * A host opt-in developer panel. It shows the document tree JSON, the current
 * selection, collaboration and Yjs health, and editor update performance.
 * It never shows access tokens or asset bytes. The sandbox enables it with
 * `?debug=1`; production hosts leave `debug` off.
 */
export function DebugPanel({
  editor,
  session,
  documentId,
  status,
  user,
  blocks,
  sections,
  threads,
  readOnly,
  open,
  onClose,
}: DebugPanelProps): JSX.Element | null {
  const [tab, setTab] = useState<DebugTab>('overview');
  const [selection, setSelection] = useState<SelectionSummary>({type: 'none'});
  const [stats, setStats] = useState<DebugStats>({
    awareness: 0,
    blocks: 0,
    comments: threads.length,
    lastDirtyElements: 0,
    lastDirtyLeaves: 0,
    latencyMs: null,
    topLevel: 0,
    unresolvedComments: threads.filter((thread) => !thread.resolved).length,
    updates: 0,
    yjsBytes: 0,
  });
  const [json, setJson] = useState('');

  const refreshStatic = useCallback(() => {
    const state = editor.getEditorState();
    const {blocks: blockCount, topLevel} = state.read(() => ({
      blocks: $walkDocumentBlocks().length,
      topLevel: $getRoot().getChildrenSize(),
    }));
    setStats((current) => ({
      ...current,
      awareness: session.awareness.getStates().size,
      blocks: blockCount,
      comments: threads.length,
      topLevel,
      unresolvedComments: threads.filter((thread) => !thread.resolved).length,
      yjsBytes: encodeStateAsUpdate(session.doc).byteLength,
    }));
    setSelection(describeSelection(editor));
  }, [editor, session, threads]);

  useEffect(() => {
    if (!open) {
      return;
    }
    refreshStatic();
    const interval = window.setInterval(refreshStatic, 1500);
    return () => window.clearInterval(interval);
  }, [open, refreshStatic]);

  useEffect(() => {
    if (!open) {
      return;
    }
    let keyDownAt: number | null = null;
    const onKeyDown = () => {
      keyDownAt = performance.now();
    };
    const unregister = editor.registerUpdateListener(
      ({dirtyElements, dirtyLeaves, editorState}) => {
        setSelection(
          editorState.read(() => {
            const current = $getSelection();
            if (current === null) {
              return {type: 'none'};
            }
            if ($isRangeSelection(current)) {
              const node = current.anchor.getNode();
              const block = $blockForNode(node);
              return {
                anchor: `${current.anchor.key}:${current.anchor.offset}`,
                blockId: block === null ? null : $getBlockId(block),
                focus: `${current.focus.key}:${current.focus.offset}`,
                sectionKey: sectionForNode(node),
                type: 'range',
              };
            }
            if ($isNodeSelection(current)) {
              return {
                nodes: current.getNodes().map((node) => node.getKey()),
                type: 'nodes',
              };
            }
            return {type: 'other', name: current.constructor.name};
          }),
        );
        const latency =
          keyDownAt === null ? null : performance.now() - keyDownAt;
        keyDownAt = null;
        setStats((current) => ({
          ...current,
          lastDirtyElements: dirtyElements.size,
          lastDirtyLeaves: dirtyLeaves.size,
          latencyMs: latency,
          updates: current.updates + 1,
        }));
      },
    );
    window.addEventListener('keydown', onKeyDown);
    return () => {
      unregister();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [editor, open]);

  useEffect(() => {
    if (!open || tab !== 'state') {
      return;
    }
    setJson(JSON.stringify(editor.getEditorState().toJSON(), null, 2));
  }, [editor, open, stats.updates, tab]);

  const copyJson = () => {
    void navigator.clipboard?.writeText(json);
  };

  const lockSummary = useMemo(() => {
    if (blocks === undefined) {
      return '0';
    }
    return String(Object.values(blocks).filter((block) => block.locked).length);
  }, [blocks]);

  if (!open) {
    return null;
  }

  const sectionCount = sections === undefined ? 0 : Object.keys(sections).length;

  return (
    <aside aria-label="Editor debug" className="lce-debug" role="dialog">
      <header className="lce-debug-header">
        <strong>Debug</strong>
        <span className="lce-debug-doc">{documentId.slice(0, 8)}</span>
        <button
          aria-label="Close debug panel"
          className="lce-debug-close"
          onClick={onClose}
          type="button"
        >
          ×
        </button>
      </header>

      <div aria-label="Debug sections" className="lce-debug-tabs" role="tablist">
        {(['overview', 'state', 'selection', 'perf'] as const).map((name) => (
          <button
            aria-selected={tab === name}
            className={`lce-debug-tab${tab === name ? ' lce-debug-tab--active' : ''}`}
            key={name}
            onClick={() => setTab(name)}
            role="tab"
            type="button"
          >
            {name}
          </button>
        ))}
      </div>

      <div className="lce-debug-body">
        {tab === 'overview' ? (
          <dl className="lce-debug-grid">
            <dt>Status</dt><dd>{status}</dd>
            <dt>User</dt><dd>{user.name}</dd>
            <dt>Read only</dt><dd>{readOnly ? 'yes' : 'no'}</dd>
            <dt>Sections</dt><dd>{sectionCount}</dd>
            <dt>Blocks</dt><dd>{stats.blocks}</dd>
            <dt>Locked blocks</dt><dd>{lockSummary}</dd>
            <dt>Top-level nodes</dt><dd>{stats.topLevel}</dd>
            <dt>Comments</dt>
            <dd>
              {stats.comments} ({stats.unresolvedComments} open)
            </dd>
            <dt>Awareness</dt><dd>{stats.awareness}</dd>
            <dt>Yjs state</dt><dd>{formatBytes(stats.yjsBytes)}</dd>
            <dt>Unsynced</dt>
            <dd>{session.provider.hasUnsyncedChanges ? 'yes' : 'no'}</dd>
          </dl>
        ) : null}

        {tab === 'state' ? (
          <>
            <button
              className="lce-debug-action"
              onClick={copyJson}
              type="button"
            >
              Copy JSON
            </button>
            <pre className="lce-debug-json">{json}</pre>
          </>
        ) : null}

        {tab === 'selection' ? (
          <pre className="lce-debug-json">
            {JSON.stringify(selection, null, 2)}
          </pre>
        ) : null}

        {tab === 'perf' ? (
          <dl className="lce-debug-grid">
            <dt>Updates since open</dt><dd>{stats.updates}</dd>
            <dt>Last dirty elements</dt><dd>{stats.lastDirtyElements}</dd>
            <dt>Last dirty leaves</dt><dd>{stats.lastDirtyLeaves}</dd>
            <dt>Last key-to-update</dt>
            <dd>
              {stats.latencyMs === null
                ? '—'
                : `${stats.latencyMs.toFixed(1)} ms`}
            </dd>
            <dt>Yjs state</dt><dd>{formatBytes(stats.yjsBytes)}</dd>
          </dl>
        ) : null}
      </div>
    </aside>
  );
}
