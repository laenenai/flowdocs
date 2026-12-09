import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { SectionEditor } from '../components/SectionEditor';
import { TreeOutline } from '../components/TreeOutline';
import { TreeReviewPanel } from '../components/TreeReviewPanel';
import { useTreeEvents } from '../hooks/useTreeEvents';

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
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (): Promise<TreeSnapshot | null> => {
    if (id === undefined) return null;
    const loaded = await getTree(id);
    setSnapshot(loaded);
    setLoadError(null);
    return loaded;
  }, [id]);

  const refreshRequirements = useCallback(async (): Promise<TreeRequirements | null> => {
    if (id === undefined) return null;
    setReviewLoading(true);
    try {
      const loaded = await getTreeRequirements(id);
      setRequirements(loaded);
      setReviewError(null);
      return loaded;
    } catch (error: unknown) {
      setReviewError(describeTreeError(error));
      return null;
    } finally {
      setReviewLoading(false);
    }
  }, [id]);

  const refreshAll = useCallback(async (): Promise<void> => {
    await Promise.all([refresh(), refreshRequirements()]);
  }, [refresh, refreshRequirements]);

  useEffect(() => {
    let active = true;
    setSnapshot(null);
    setRequirements(null);
    setLoadError(null);
    setReviewError(null);
    setReviewLoading(true);
    setSelectedId(null);
    if (id === undefined) return;
    getTree(id)
      .then((loaded) => {
        if (active) setSnapshot(loaded);
      })
      .catch((error: unknown) => {
        if (active) setLoadError(describeTreeError(error));
      });
    getTreeRequirements(id)
      .then((loaded) => {
        if (active) {
          setRequirements(loaded);
          setReviewError(null);
        }
      })
      .catch((error: unknown) => {
        if (active) setReviewError(describeTreeError(error));
      })
      .finally(() => {
        if (active) setReviewLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id]);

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
  const rootOption = rootOptions[0];

  async function runMutation(operation: () => Promise<unknown>, nextSelection?: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await operation();
      const loaded = await refresh();
      if (nextSelection !== undefined) {
        setSelectedId(nextSelection);
      } else if (selectedId !== null && loaded !== null && !loaded.nodes.some((node) => node.id === selectedId)) {
        setSelectedId(null);
      }
      void result;
    } catch (error: unknown) {
      setActionError(describeTreeError(error));
      if (error instanceof ApiError && (error.status === 409 || error.status === 428)) {
        await refresh().catch(() => undefined);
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
            Back to trees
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

  return (
    <main className="page tree-page">
      <div className="document-toolbar">
        <Link className="document-back-link" to="/">
          <span aria-hidden="true">←</span> Back to trees
        </Link>
        <span className="muted">Tree version {snapshot.treeVersion}</span>
      </div>

      <header className="tree-heading" data-tree-document-id={snapshot.documentId}>
        {/*
         * Debug-agent extension point: members, mentions, and commands UI can
         * mount here with the tree documentId (`snapshot.documentId`), without
         * taking over the section editor or the review panel.
         */}
        <h1>{rootNode?.label ?? 'Tree'}</h1>
        <p className="muted">
          Select a section to edit it. Structure actions come from the server's
          authoring policy.
        </p>
      </header>

      {actionError !== null ? (
        <div className="banner banner-error" role="alert">
          {actionError}
        </div>
      ) : null}

      <div className="tree-workspace">
        <section className="tree-structure" aria-label="Tree structure">
          {rootOption !== undefined ? (
            <div className="tree-add-root">
              {rootOptions.length > 1 ? (
                <select aria-label="Root section type" defaultValue="0">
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
                key={`${selectedNode.contentDocumentId}:${snapshot.treeVersion}`}
                documentId={snapshot.documentId}
                contentDocumentId={selectedNode.contentDocumentId}
                readOnly={selectedReadOnly}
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
        </section>
      </div>
    </main>
  );
}
