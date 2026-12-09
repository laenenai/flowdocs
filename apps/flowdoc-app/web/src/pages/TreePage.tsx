import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import { ApiError } from '../api/client';
import {
  addTreeNode,
  describeTreeError,
  getTree,
  moveTreeNode,
  removeTreeNode,
  renameTreeNode,
  type TreeSnapshot,
  type TreeNode,
} from '../api/trees';
import { getTreeRequirements, type TreeRequirements } from '../api/review';
import { useAuth } from '../auth/AuthProvider';
import { useHostCommands } from '../commands/useHostCommands';
import { HistoryPanel } from '../components/HistoryPanel';
import { SectionEditor } from '../components/SectionEditor';
import { TreeOutline } from '../components/TreeOutline';
import { TreeReviewPanel } from '../components/TreeReviewPanel';
import { useTreeEvents } from '../hooks/useTreeEvents';
import { MembersDialog } from '../members/MembersDialog';
import { useDocumentMembers } from '../members/useDocumentMembers';
import { useMentionCandidates } from '../mentions/useMentionCandidates';

function directChildren(nodes: readonly TreeNode[], parentId: string): TreeNode[] {
  return nodes
    .filter((node) => node.parentId === parentId)
    .sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
}

function optionLabel(label: string | { en?: string; ar?: string }, fallback: string): string {
  if (typeof label === 'string') return label;
  return label.en ?? label.ar ?? fallback;
}

/**
 * The tree workspace: structure outline, add-at-root/add-child, and exactly
 * one section editor bound to the selected node's content document. Every
 * authoring action available here is declared by the server's per-node
 * `authoring` hint; the page never infers policy from a role or capability.
 */
export function TreePage() {
  const { id } = useParams<{ id: string }>();
  const [snapshot, setSnapshot] = useState<TreeSnapshot | null>(null);
  const [requirements, setRequirements] = useState<TreeRequirements | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewLoading, setReviewLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rootChoice, setRootChoice] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Bumped after a section-content restore so the editor remounts against the
  // restored live state instead of keeping stale local Yjs content.
  const [contentRevision, setContentRevision] = useState(0);
  const [membersOpen, setMembersOpen] = useState(false);

  // Membership is scoped to the tree container, not the selected section.
  // The BFF derives the person id from the session email, with the identity
  // id as the fallback, so the SPA uses the same derivation.
  const { user } = useAuth();
  const currentPersonId = user
    ? user.email.trim().toLowerCase() || user.id
    : '';
  const appDocumentId = snapshot?.documentId ?? '';
  const { isMember } = useDocumentMembers(appDocumentId, currentPersonId);
  const mentions = useMentionCandidates(appDocumentId, isMember);
  const commands = useHostCommands();

  // Monotonic request ids per resource: a late response from an older
  // refresh is discarded instead of regressing the snapshot or projection.
  const treeRequestSeq = useRef(0);
  const requirementsRequestSeq = useRef(0);
  // One in-flight full refresh at a time so a burst of stream events does not
  // fan out into duplicate tree/requirements reads.
  const refreshAllRef = useRef<Promise<void> | null>(null);

  const refresh = useCallback(async (): Promise<TreeSnapshot | null> => {
    if (id === undefined) return null;
    const request = ++treeRequestSeq.current;
    try {
      const loaded = await getTree(id);
      if (request !== treeRequestSeq.current) return null;
      setSnapshot(loaded);
      setLoadError(null);
      return loaded;
    } catch (error: unknown) {
      if (request !== treeRequestSeq.current) return null;
      setLoadError(describeTreeError(error));
      return null;
    }
  }, [id]);

  const refreshRequirements = useCallback(async (): Promise<TreeRequirements | null> => {
    if (id === undefined) return null;
    const request = ++requirementsRequestSeq.current;
    setReviewLoading(true);
    try {
      const loaded = await getTreeRequirements(id);
      if (request !== requirementsRequestSeq.current) return null;
      setRequirements(loaded);
      setReviewError(null);
      return loaded;
    } catch (error: unknown) {
      if (request !== requirementsRequestSeq.current) return null;
      setReviewError(describeTreeError(error));
      return null;
    } finally {
      if (request === requirementsRequestSeq.current) {
        setReviewLoading(false);
      }
    }
  }, [id]);

  const refreshAll = useCallback((): Promise<void> => {
    if (refreshAllRef.current !== null) return refreshAllRef.current;
    const request = Promise.all([refresh(), refreshRequirements()]).then(
      () => undefined,
    );
    refreshAllRef.current = request;
    const clear = (): void => {
      if (refreshAllRef.current === request) refreshAllRef.current = null;
    };
    void request.then(clear, clear);
    return request;
  }, [refresh, refreshRequirements]);

  useEffect(() => {
    // Invalidate any request started for the previous document before the
    // next load begins, including one still in flight.
    treeRequestSeq.current += 1;
    requirementsRequestSeq.current += 1;
    refreshAllRef.current = null;
    setSnapshot(null);
    setRequirements(null);
    setLoadError(null);
    setReviewError(null);
    setReviewLoading(true);
    setSelectedId(null);
    setRootChoice(0);
    setMembersOpen(false);
    if (id === undefined) return;
    void refresh();
    void refreshRequirements();
    return () => {
      treeRequestSeq.current += 1;
      requirementsRequestSeq.current += 1;
      refreshAllRef.current = null;
    };
  }, [id, refresh, refreshRequirements]);

  useTreeEvents(id ?? '', () => {
    void refreshAll();
  });

  const rootNode = useMemo(
    () => snapshot?.nodes.find((node) => node.id === snapshot.rootId) ?? null,
    [snapshot],
  );
  const selectedNode = useMemo(
    () => snapshot?.nodes.find((node) => node.id === selectedId) ?? null,
    [selectedId, snapshot],
  );
  const rootOptions = rootNode?.authoring?.addOptions ?? [];
  const rootChoiceIndex =
    rootChoice < rootOptions.length ? rootChoice : 0;
  const rootOption = rootOptions[rootChoiceIndex];

  async function runMutation(operation: () => Promise<unknown>, nextSelection?: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await operation();
      const loaded = await refresh();
      await refreshRequirements();
      if (nextSelection !== undefined) {
        setSelectedId(nextSelection);
      } else if (selectedId !== null && loaded !== null && !loaded.nodes.some((node) => node.id === selectedId)) {
        setSelectedId(null);
      }
      void result;
    } catch (error: unknown) {
      setActionError(describeTreeError(error));
      if (error instanceof ApiError && (error.status === 409 || error.status === 428)) {
        await refreshAll();
      }
    } finally {
      setBusy(false);
    }
  }

  function handleAdd(
    parentId: string,
    sectionTypeKey: string,
    placementKey: string | null,
    position: number,
  ): void {
    if (snapshot === null || id === undefined) return;
    void runMutation(async () => {
      const result = await addTreeNode(
        id,
        { parentId, sectionTypeKey, placementKey, position },
        snapshot.treeVersion,
      );
      setSelectedId(result.node.id);
      return result;
    });
  }

  function handleAddAtRoot(): void {
    if (snapshot === null || rootNode === null || rootOption === undefined) return;
    const position = directChildren(snapshot.nodes, rootNode.id).length;
    handleAdd(rootNode.id, rootOption.sectionTypeKey, rootOption.placementKey, position);
  }

  function handleRename(nodeId: string, label: string): void {
    if (snapshot === null || id === undefined) return;
    void runMutation(() => renameTreeNode(id, nodeId, label, snapshot.treeVersion));
  }

  function handleMove(nodeId: string, parentId: string, position: number): void {
    if (snapshot === null || id === undefined) return;
    void runMutation(() => moveTreeNode(id, nodeId, parentId, position, snapshot.treeVersion));
  }

  function handleRemove(nodeId: string): void {
    if (snapshot === null || id === undefined) return;
    void runMutation(() => removeTreeNode(id, nodeId, snapshot.treeVersion));
  }

  if (loadError !== null) {
    return (
      <main className="page tree-page">
        <div className="banner banner-error" role="alert">
          <h1>Could not open this tree</h1>
          <p>{loadError}</p>
          <Link className="button" to="/">
            Back to FlowDocs
          </Link>
        </div>
      </main>
    );
  }

  if (snapshot === null) {
    return (
      <main className="page tree-page">
        <div className="loading-panel" aria-busy="true">
          Loading tree…
        </div>
      </main>
    );
  }

  const selectedReadOnly = selectedNode?.capabilities?.edit !== true;
  const isTreeOwner = rootNode?.authoring !== undefined;

  return (
    <main className="page tree-page">
      <div className="document-toolbar">
        <Link className="document-back-link" to="/">
          <span aria-hidden="true">←</span> Back to FlowDocs
        </Link>
        <span className="muted">FlowDoc version {snapshot.treeVersion}</span>
      </div>

      <header className="tree-heading" data-tree-document-id={snapshot.documentId}>
        <div className="tree-heading-copy">
          <h1>{rootNode?.label ?? 'Tree'}</h1>
          <p className="muted">
            Select a section to edit it. Structure actions come from the server's
            authoring policy.
          </p>
        </div>
        <div className="tree-heading-actions">
          <button
            type="button"
            className="button"
            onClick={() => setMembersOpen(true)}
            disabled={currentPersonId === ''}
          >
            Members
          </button>
        </div>
      </header>

      {actionError !== null ? (
        <div className="banner banner-error" role="alert">
          {actionError}
        </div>
      ) : null}

      <div className="tree-workspace">
        <section className="tree-structure" aria-label="FlowDoc structure">
          {rootOption !== undefined ? (
            <div className="tree-add-root">
              {rootOptions.length > 1 ? (
                <select
                  aria-label="Root section type"
                  value={String(rootChoiceIndex)}
                  onChange={(event) =>
                    setRootChoice(Number(event.currentTarget.value))
                  }
                >
                  {rootOptions.map((option, index) => (
                    <option key={`${option.sectionTypeKey}\n${option.placementKey ?? ''}`} value={index}>
                      {optionLabel(option.label, option.sectionTypeKey)}
                    </option>
                  ))}
                </select>
              ) : null}
              <button
                type="button"
                className="button button-primary"
                disabled={busy || rootNode?.authoring?.actions.addChild !== true}
                onClick={handleAddAtRoot}
              >
                Add section
              </button>
            </div>
          ) : null}

          <TreeOutline
            nodes={snapshot.nodes}
            rootId={snapshot.rootId ?? ''}
            selectedId={selectedId}
            onSelect={setSelectedId}
            onAdd={handleAdd}
            onRename={handleRename}
            onMove={handleMove}
            onRemove={handleRemove}
          />
        </section>

        <section className="tree-detail" aria-label="Selected section">
          {selectedNode === null ? (
            <p className="muted tree-detail-empty">Select a section to edit it.</p>
          ) : selectedNode.contentDocumentId === null ? (
            <p className="muted tree-detail-empty">
              This section's content is hosted outside the document editor.
            </p>
          ) : (
            <>
              <SectionEditor
                // A collab token is bound to the tree generation it was
                // minted for; any structural mutation closes the room. Key
                // the editor by version so a mutation remounts it with a
                // freshly minted token for the current generation.
                key={`${selectedNode.contentDocumentId}:${snapshot.treeVersion}:${contentRevision}`}
                documentId={snapshot.documentId}
                contentDocumentId={selectedNode.contentDocumentId}
                readOnly={selectedReadOnly}
                canComment={selectedNode.capabilities?.comment === true}
                mentions={mentions.config}
                commands={commands.config}
              />
              {/*
               * Debug-agent extension point: this is the tree-level context
               * (the tree documentId is `snapshot.documentId`); members,
               * mentions, and commands can mount beside the editor without
               * changing the section binding.
               */}
              <div className="tree-agent-slot" data-tree-document-id={snapshot.documentId} />
            </>
          )}

          <TreeReviewPanel
            documentId={snapshot.documentId}
            projection={requirements}
            loading={reviewLoading}
            error={reviewError}
            onRefresh={refreshAll}
          />

          <HistoryPanel
            documentId={snapshot.documentId}
            treeVersion={snapshot.treeVersion}
            contentDocumentId={selectedNode?.contentDocumentId ?? null}
            canRestoreContent={selectedNode?.capabilities?.edit === true}
            isTreeOwner={isTreeOwner}
            onContentRestored={async () => {
              setContentRevision((revision) => revision + 1);
              await refreshAll();
            }}
            onTreeRestored={refreshAll}
            onRefreshRequired={refreshAll}
          />
        </section>
      </div>

      {membersOpen ? (
        <MembersDialog
          open
          onClose={() => setMembersOpen(false)}
          documentId={snapshot.documentId}
          currentPersonId={currentPersonId}
        />
      ) : null}
    </main>
  );
}
