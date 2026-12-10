import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useCollaborationSocket, type BlockPolicyMap } from 'flowdoc';

import { ApiError } from '../api/client';
import {
  addTreeNode,
  describeTreeError,
  getTree,
  moveTreeNode,
  removeTreeNode,
  renameTreeNode,
  updateSectionTitle,
  type TreeSnapshot,
  type TreeNode,
} from '../api/trees';
import {
  getTreeRequirements,
  type TreeRequirements,
  type TreeSectionRequirement,
} from '../api/review';
import { useAuth } from '../auth/AuthProvider';
import { useHostCommands } from '../commands/useHostCommands';
import { HistoryPanel } from '../components/HistoryPanel';
import { SectionEditor } from '../components/SectionEditor';
import { SectionPreview } from '../components/SectionPreview';
import { SectionTitle } from '../components/SectionTitle';
import { TreeOutline, type TreeOutlineStatus } from '../components/TreeOutline';
import { TreeReviewPanel } from '../components/TreeReviewPanel';
import { orderTreeNodes } from '../components/treeOrder';
import { useAppConfig } from '../hooks/useAppConfig';
import { useCollabToken } from '../hooks/useCollabToken';
import { useNearViewport } from '../hooks/useNearViewport';
import { useSectionSpy } from '../hooks/useSectionSpy';
import { useContentEvents } from '../hooks/useContentEvents';
import { useTreeEvents } from '../hooks/useTreeEvents';
import { MembersDialog } from '../members/MembersDialog';
import { useDocumentMembers } from '../members/useDocumentMembers';
import { useMentionCandidates } from '../mentions/useMentionCandidates';

/**
 * The BFF rejects a content-event subscription that names more than this many
 * documents. The preview stream stays bounded by the viewport, but a tall
 * document can still expose more near previews than the server accepts.
 */
const MAX_PREVIEW_DOCUMENTS = 50;

function directChildren(nodes: readonly TreeNode[], parentId: string): TreeNode[] {
  return nodes
    .filter((node) => node.parentId === parentId)
    .sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
}

function optionLabel(label: string | { en?: string; ar?: string }, fallback: string): string {
  if (typeof label === 'string') return label;
  return label.en ?? label.ar ?? fallback;
}

function blockingFailures(section: TreeSectionRequirement): number {
  const sectionChecks = section.checks.filter(
    (check) => check.status === 'fail' && check.severity === 'blocking',
  ).length;
  const blockChecks = section.blocks.reduce(
    (total, block) =>
      total +
      block.checks.filter(
        (check) => check.status === 'fail' && check.severity === 'blocking',
      ).length,
    0,
  );
  return sectionChecks + blockChecks;
}

function statusLabel(status: TreeOutlineStatus): string {
  const state = status.state.charAt(0).toUpperCase() + status.state.slice(1);
  return status.blockingFailures > 0
    ? `${state} · ${status.blockingFailures} blocking`
    : state;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function scrollToSection(nodeId: string): void {
  const element = document.getElementById(`node-${nodeId}`);
  if (element === null) return;
  element.scrollIntoView?.({
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    block: 'start',
  });
}

function liveEligible(node: TreeNode): boolean {
  if (node.contentDocumentId === null) return false;
  return node.capabilities?.edit === true || node.capabilities?.comment === true;
}

/**
 * The FlowDoc workspace: a continuous column of every section the server
 * returned, a sticky navigator, and a live inline editor for each section near
 * the viewport (plus the focused one). Authoring actions come only from the
 * server's per-node `authoring` hint; visibility is never inferred or widened
 * on the client.
 */
export function TreePage() {
  const { id } = useParams<{ id: string }>();
  const [snapshot, setSnapshot] = useState<TreeSnapshot | null>(null);
  const [requirements, setRequirements] = useState<TreeRequirements | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewLoading, setReviewLoading] = useState(true);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [visibleId, setVisibleId] = useState<string | null>(null);
  const [rootChoice, setRootChoice] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [sectionsOpen, setSectionsOpen] = useState(false);
  const [contentRevisions, setContentRevisions] = useState<Record<string, number>>({});
  // Bumped only by structural tree events. A label-only title edit refreshes
  // the snapshot but must keep the live editors (and their Yjs providers)
  // mounted, so it never touches this counter.
  const [structuralRevision, setStructuralRevision] = useState(0);
  // Programmatic jumps suppress the scroll-spy briefly so smooth scrolling
  // does not flicker the highlight through every section it passes.
  const suppressSpyUntil = useRef(0);

  // Membership is scoped to the tree container, not the active section.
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

  // The page owns one collaboration socket and one tree-scoped token that
  // every live section editor shares. The token is page-scoped: it is
  // refreshed on its own expiry schedule, not reminted per tree generation.
  const { config, error: configError } = useAppConfig();
  const socket = useCollaborationSocket(config?.collabUrl ?? '');
  const {
    token: treeToken,
    error: treeTokenError,
    refresh: refreshTreeToken,
  } = useCollabToken(snapshot?.documentId ?? '', 'tree');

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
    setFocusedId(null);
    setVisibleId(null);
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

  useTreeEvents(id ?? '', (event) => {
    // A section-title edit is a label-only rename, delivered either per-event
    // (owners) or as a recipient invalidation. Refresh the label and
    // requirements projection, but leave the live editors alone. Every other
    // event may have closed the tree's content rooms, so remount by bumping
    // the structural revision.
    const labelOnly =
      (event.type === 'tree.node.renamed' || event.type === 'tree.invalidated') &&
      event.labelOnly === true;
    if (!labelOnly) {
      setStructuralRevision((value) => value + 1);
    }
    void refreshAll();
  });

  const ordered = useMemo(
    () => (snapshot === null ? [] : orderTreeNodes(snapshot.nodes, snapshot.rootId ?? '')),
    [snapshot],
  );
  const rootNode = useMemo(
    () => snapshot?.nodes.find((node) => node.id === snapshot.rootId) ?? null,
    [snapshot],
  );
  // The root may be a bare container (hosted title) or, in a section-scoped
  // snapshot, a real section. Only a content-less root is treated as a title.
  const sectionOrdered = useMemo(
    () =>
      ordered.filter(
        ({ node }) =>
          !(node.id === snapshot?.rootId && node.contentDocumentId === null),
      ),
    [ordered, snapshot?.rootId],
  );
  const sectionIds = useMemo(
    () => sectionOrdered.map(({ node }) => node.id),
    [sectionOrdered],
  );
  // Content ids that currently have a live editor. A live editor receives its
  // content over Hocuspocus, so a stray preview event must not remount it (the
  // remount's destroy publishes another event and can feed a remount loop).
  const liveContentIdsRef = useRef<Set<string>>(new Set());
  const bumpContentRevision = useCallback(
    (documentId: string, force = false): void => {
      if (!force && liveContentIdsRef.current.has(documentId)) return;
      setContentRevisions((current) => ({
        ...current,
        [documentId]: (current[documentId] ?? 0) + 1,
      }));
    },
    [],
  );
  const focusedNode = useMemo(
    () => snapshot?.nodes.find((node) => node.id === focusedId) ?? null,
    [focusedId, snapshot],
  );
  const statusByNode = useMemo(() => {
    const map = new Map<string, TreeOutlineStatus>();
    for (const section of requirements?.sections ?? []) {
      if (section.review === 'none') continue;
      map.set(section.nodeId, {
        state: section.state,
        blockingFailures: blockingFailures(section),
      });
    }
    return map;
  }, [requirements]);
  // Per-block lock policies for the live editors. Section content documents are
  // flat, so the block map is the operative policy: a writable section with
  // some locked blocks stays editable in its unlocked blocks. The requirements
  // projection carries no block instructions, so `instructions` is always null.
  // Until the first projection loads, the editor is kept read-only (below) so a
  // locked block cannot fail open in the gap.
  const blockPoliciesByNode = useMemo(() => {
    const byNode = new Map<string, BlockPolicyMap>();
    for (const section of requirements?.sections ?? []) {
      const blocks: BlockPolicyMap = {};
      for (const block of section.blocks) {
        blocks[block.blockId] = {
          blockId: block.blockId,
          label: optionLabel(block.label, block.blockKey),
          instructions: null,
          locked: block.locked,
        };
      }
      byNode.set(section.nodeId, blocks);
    }
    return byNode;
  }, [requirements]);

  const rootOptions = rootNode?.authoring?.addOptions ?? [];
  const rootChoiceIndex = rootChoice < rootOptions.length ? rootChoice : 0;
  const rootOption = rootOptions[rootChoiceIndex];

  const focusNode = useCallback(
    (nodeId: string, scroll: boolean): void => {
      const node = snapshot?.nodes.find((entry) => entry.id === nodeId);
      if (node === undefined) return;
      setVisibleId(nodeId);
      setFocusedId(nodeId);
      setSectionsOpen(false);
      if (scroll) {
        suppressSpyUntil.current = Date.now() + 800;
        scrollToSection(nodeId);
      }
    },
    [snapshot],
  );

  const handleVisible = useCallback((nodeId: string): void => {
    if (Date.now() < suppressSpyUntil.current) return;
    setVisibleId(nodeId);
  }, []);

  const near = useNearViewport(sectionIds);
  const spy = useSectionSpy({
    nodeIds: sectionIds,
    enabled: sectionIds.length > 0,
    onVisible: handleVisible,
  });
  // Each section element feeds both observers: the spy drives the visible
  // highlight and the near hook decides which live editors may mount.
  const registrars = useRef(new Map<string, (element: HTMLElement | null) => void>());
  function sectionRef(nodeId: string): (element: HTMLElement | null) => void {
    let registrar = registrars.current.get(nodeId);
    if (registrar === undefined) {
      const spyRegistrar = spy.register(nodeId);
      const nearRegistrar = near.register(nodeId);
      registrar = (element) => {
        spyRegistrar(element);
        nearRegistrar(element);
      };
      registrars.current.set(nodeId, registrar);
    }
    return registrar;
  }
  // Live editors mount near the viewport or when the reader focuses a section
  // from the outline. Focus never unmounts a section that is already live.
  const liveNodeIds = useMemo(() => {
    const live = new Set(near.nearIds);
    if (focusedId !== null) live.add(focusedId);
    return live;
  }, [focusedId, near.nearIds]);
  // Keep the guard current on every render; the preview stream can deliver an
  // event for a section that just became live while the subscription is still
  // debouncing its own update.
  liveContentIdsRef.current = new Set(
    sectionOrdered.flatMap(({ node }) =>
      node.contentDocumentId !== null &&
      liveNodeIds.has(node.id) &&
      liveEligible(node)
        ? [node.contentDocumentId]
        : [],
    ),
  );
  // Preview events are bounded by the viewport, not the document: only the
  // non-live sections near the reader have a preview worth refreshing. Live
  // editors track changes through Hocuspocus and never need this stream. Slice
  // to the BFF's per-request cap so a tall document cannot overflow the stream.
  const previewDocumentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const { node } of sectionOrdered) {
      if (node.contentDocumentId === null) continue;
      if (liveNodeIds.has(node.id) && liveEligible(node)) continue;
      if (!near.nearIds.has(node.id)) continue;
      ids.add(node.contentDocumentId);
    }
    return [...ids].slice(0, MAX_PREVIEW_DOCUMENTS);
  }, [liveNodeIds, near.nearIds, sectionOrdered]);
  const resyncPreviewRevisions = useCallback((): void => {
    setContentRevisions((current) => {
      const next = { ...current };
      for (const documentId of previewDocumentIds) {
        next[documentId] = (next[documentId] ?? 0) + 1;
      }
      return next;
    });
  }, [previewDocumentIds]);
  useContentEvents(
    previewDocumentIds,
    bumpContentRevision,
    resyncPreviewRevisions,
  );

  async function runMutation(operation: () => Promise<unknown>, nextActive?: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await operation();
      const loaded = await refresh();
      await refreshRequirements();
      if (nextActive !== undefined) {
        setFocusedId(nextActive);
      } else if (focusedId !== null && loaded !== null && !loaded.nodes.some((node) => node.id === focusedId)) {
        setFocusedId(null);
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
      setFocusedId(result.node.id);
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

  async function saveSectionTitle(
    node: TreeNode,
    label: string,
  ): Promise<boolean> {
    if (snapshot === null || node.contentDocumentId === null || busy) {
      return false;
    }
    setBusy(true);
    setActionError(null);
    try {
      await updateSectionTitle(node.contentDocumentId, label, snapshot.treeVersion);
      await refresh();
      await refreshRequirements();
      return true;
    } catch (error: unknown) {
      setActionError(describeTreeError(error));
      if (error instanceof ApiError && (error.status === 409 || error.status === 428)) {
        await refreshAll();
      }
      return false;
    } finally {
      setBusy(false);
    }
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
          <h1>Could not open this FlowDoc</h1>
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
          Loading FlowDoc…
        </div>
      </main>
    );
  }

  const isTreeOwner = rootNode?.authoring !== undefined;
  // A token refresh failure does not invalidate the last good token, so the
  // editor stays mounted while a retained token is usable. Only a genuinely
  // absent token (or a boot configuration failure) leaves live sections with
  // nothing to authenticate with.
  const collaborationUnavailable =
    configError !== null || (treeTokenError !== null && treeToken === null);
  const summary = requirements?.summary;
  const progress =
    summary !== undefined && (summary.requiredTotal > 0 || summary.blockingFailures > 0)
      ? [
          summary.requiredTotal > 0
            ? `${summary.requiredAccepted} of ${summary.requiredTotal} accepted`
            : null,
          summary.blockingFailures > 0 ? `${summary.blockingFailures} blocking` : null,
        ]
          .filter((part): part is string => part !== null)
          .join(' · ')
      : null;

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
          <h1>{rootNode?.label ?? 'FlowDoc'}</h1>
          <p className="muted">
            Scroll to a section to edit it. Structure actions come from the
            server's authoring policy.
          </p>
          {progress !== null ? (
            <p className="tree-progress" data-testid="tree-progress">
              {progress}
            </p>
          ) : null}
        </div>
        <div className="tree-heading-actions">
          <button
            type="button"
            className="button tree-sections-toggle"
            aria-controls="flowdoc-navigator"
            aria-expanded={sectionsOpen}
            onClick={() => setSectionsOpen((open) => !open)}
          >
            Sections
          </button>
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

      {/* A token refresh error is page-scoped: one banner instead of a
          duplicate alert for every live section. The retained token is still
          usable, so the banner only offers Retry when there is no token. */}
      {treeTokenError !== null ? (
        <div className="banner banner-error" role="alert">
          Could not authenticate this section editor. {treeTokenError.message}
          {treeToken === null ? (
            <button
              type="button"
              className="button"
              onClick={() => void refreshTreeToken()}
            >
              Retry
            </button>
          ) : null}
        </div>
      ) : null}
      {configError !== null ? (
        <div className="banner banner-error" role="alert">
          Could not load the collaboration configuration. {configError.message}
        </div>
      ) : null}

      <div className="tree-workspace">
        {sectionsOpen ? (
          <button
            type="button"
            className="tree-drawer-backdrop"
            aria-label="Close sections"
            onClick={() => setSectionsOpen(false)}
          />
        ) : null}
        <aside
          id="flowdoc-navigator"
          className={`tree-structure${sectionsOpen ? ' is-open' : ''}`}
          aria-label="FlowDoc sections"
        >
          {sectionOrdered.length > 0 && rootOption !== undefined ? (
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
            activeId={focusedId}
            visibleId={visibleId}
            statusByNode={statusByNode}
            onActivate={(nodeId) => focusNode(nodeId, true)}
            onAdd={handleAdd}
            onRename={handleRename}
            onMove={handleMove}
            onRemove={handleRemove}
            busy={busy}
          />
        </aside>

        <div className="tree-document" aria-label="FlowDoc document">
          {sectionOrdered.length === 0 ? (
            <div className="flowdoc-empty">
              {rootOption !== undefined && rootNode?.authoring?.actions.addChild === true ? (
                <>
                  <p>This FlowDoc is empty.</p>
                  <button
                    type="button"
                    className="button button-primary"
                    disabled={busy}
                    onClick={handleAddAtRoot}
                  >
                    Add the first section
                  </button>
                </>
              ) : (
                <p>This FlowDoc has no sections yet.</p>
              )}
            </div>
          ) : null}

          {sectionOrdered.map(({ node, depth }) => {
            const status = statusByNode.get(node.id);
            const isActive = focusedId === node.id;
            const canEdit = node.capabilities?.edit === true;
            const canComment = node.capabilities?.comment === true;
            const isLive = liveNodeIds.has(node.id) && liveEligible(node);
            const blocks = blockPoliciesByNode.get(node.id);
            const hasLockedBlocks = Object.values(blocks ?? {}).some(
              (block) => block.locked,
            );
            return (
              <section
                key={node.id}
                id={`node-${node.id}`}
                ref={sectionRef(node.id)}
                className={`flowdoc-section${isActive ? ' is-active' : ''}`}
                data-section-node-id={node.id}
                data-node-id={node.id}
                aria-labelledby={`node-${node.id}-heading`}
                onClick={isLive ? () => setFocusedId(node.id) : undefined}
              >
                <header className="flowdoc-section-heading-row">
                  <div className="flowdoc-section-heading-copy">
                    <SectionTitle
                      level={depth <= 1 ? 2 : 3}
                      headingId={`node-${node.id}-heading`}
                      label={node.label}
                      canEdit={canEdit && node.contentDocumentId !== null}
                      busy={busy}
                      onSave={(label) => saveSectionTitle(node, label)}
                    />
                    <span className="flowdoc-section-type">
                      {node.sectionTypeKey ?? 'section'}
                    </span>
                  </div>
                  <div className="flowdoc-section-actions">
                    {status !== undefined ? (
                      <span
                        className={`tree-outline-status is-${status.state}`}
                        title={statusLabel(status)}
                      >
                        {statusLabel(status)}
                      </span>
                    ) : null}
                    {!canEdit ? (
                      <span className="flowdoc-section-readonly">Read-only</span>
                    ) : null}
                    {hasLockedBlocks ? (
                      <span className="flowdoc-section-readonly">Locked</span>
                    ) : null}
                  </div>
                </header>

                {node.contentDocumentId === null ? (
                  <p className="muted flowdoc-hosted">
                    This section's content is hosted outside the document editor.
                  </p>
                ) : isLive && collaborationUnavailable ? null : isLive && config !== null ? (
                  <SectionEditor
                    // Structural events (add/move/remove/owner rename) close
                    // the tree's content rooms, so the structural revision
                    // remounts the editor to rejoin the current generation.
                    // Label-only title edits deliberately leave it untouched.
                    // The shared page token is unchanged.
                    key={`${node.contentDocumentId}:${structuralRevision}:${contentRevisions[node.contentDocumentId] ?? 0}`}
                    documentId={snapshot.documentId}
                    contentDocumentId={node.contentDocumentId}
                    readOnly={!canEdit || requirements === null}
                    canComment={canComment}
                    blocks={blocks}
                    mentions={mentions.config}
                    commands={commands.config}
                    collabUrl={config.collabUrl}
                    collaborationSocket={socket ?? undefined}
                    accessToken={treeToken ?? undefined}
                    refreshAccessToken={refreshTreeToken}
                  />
                ) : isLive ? (
                  <div className="loading-panel" aria-busy="true">
                    Preparing the section editor…
                  </div>
                ) : (
                  <SectionPreview
                    key={`${node.contentDocumentId}:${structuralRevision}`}
                    contentDocumentId={node.contentDocumentId}
                    revision={contentRevisions[node.contentDocumentId] ?? 0}
                  />
                )}
              </section>
            );
          })}

          {/*
           * Debug-agent extension point: this is the tree-level context (the
           * tree documentId is `snapshot.documentId`); members, mentions, and
           * commands can mount beside the editor without changing the
           * section binding.
           */}
          <div className="tree-agent-slot" data-tree-document-id={snapshot.documentId} />

          <aside className="flowdoc-rail" aria-label="FlowDoc review and history">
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
              contentDocumentId={focusedNode?.contentDocumentId ?? null}
              canRestoreContent={focusedNode?.capabilities?.edit === true}
              isTreeOwner={isTreeOwner}
              onContentRestored={async () => {
                // Remount the restored section's editor so it re-reads the
                // restored live state instead of keeping stale local Yjs
                // content. Other live editors keep their identity.
                if (
                  focusedNode !== null &&
                  focusedNode.contentDocumentId !== null
                ) {
                  bumpContentRevision(focusedNode.contentDocumentId, true);
                }
                await refreshAll();
              }}
              onTreeRestored={refreshAll}
              onRefreshRequired={refreshAll}
            />
          </aside>
        </div>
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
