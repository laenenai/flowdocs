import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Link, useParams} from 'react-router-dom';
import {
  CollaborativeEditor,
  useCollaborationSocket,
  type EditorStatus,
} from 'flowdoc';
import {
  ApiError,
  createDevToken,
  createScopedDevToken,
  getAuthConfig,
  getProjectedDocumentTree,
  setApiAccessToken,
  type AuthMode,
  type DocumentRole,
  type ProjectedDocumentTreeSnapshot,
  type TreeGrant,
} from '../api';
import {canEditTreeContent, planScopedProviderGrants, preserveTreeSelection, treeAuthoringErrorMessage} from '../treeAuthoring/model';
import {TreeOutline} from '../treeAuthoring/TreeOutline';
import {RemoveNodeDialog} from '../treeAuthoring/RemoveNodeDialog';
import {GrantReviewDialog} from '../treeAuthoring/GrantReviewDialog';
import {useTreeAuthoring} from '../treeAuthoring/useTreeAuthoring';
import {createTreeEventCoalescer, subscribeTreeEvents} from '../tree-events';
import {planContentTokens} from '../tree';
import {useLocalUser} from '../useLocalUser';
import {TreeHistoryPanel} from './TreeHistoryPanel';

const DEFAULT_COLLAB_URL = 'ws://localhost:1234';
const collabUrl = import.meta.env.VITE_COLLAB_URL?.trim() || DEFAULT_COLLAB_URL;
type LoadState = 'loading' | 'ready' | 'error';
type Binding = {nodeId: string; documentId: string};
type ScopedConfig = {role: Exclude<DocumentRole, 'owner'>; bindings: Binding[]};
type GrantConfig = {bucket: string; prefix: string; role: DocumentRole; ownerGrant: TreeGrant; scoped: ScopedConfig | null};

function scopedConfig(treeId: string): ScopedConfig | null {
  const parameters = new URLSearchParams(window.location.search);
  const role = parameters.get('scoped');
  if (role !== 'viewer' && role !== 'commenter' && role !== 'editor') return null;
  const bindings = (parameters.get('bindings') ?? '').split(',').flatMap((entry) => {
    const separator = entry.indexOf(':');
    if (separator <= 0) return [];
    return [{nodeId: entry.slice(0, separator), documentId: entry.slice(separator + 1)}];
  });
  return {
    role,
    bindings: bindings.filter((binding) => binding.nodeId && binding.documentId && binding.nodeId !== treeId),
  };
}

function grant(treeId: string, bucket: string, prefix: string, role: DocumentRole, binding?: Binding): TreeGrant {
  return {treeId, bucket, prefix, role, ...binding};
}

export function TreePage() {
  const {id} = useParams<{id: string}>();
  const treeId = id ?? '';
  const {user} = useLocalUser();
  const scoped = useMemo(() => scopedConfig(treeId), [treeId]);
  const [snapshot, setSnapshot] = useState<ProjectedDocumentTreeSnapshot | null>(null);
  const [grantConfig, setGrantConfig] = useState<GrantConfig | null>(null);
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [authorizationGeneration, setAuthorizationGeneration] = useState(0);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<EditorStatus>('connecting');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [removeNodeId, setRemoveNodeId] = useState<string | null>(null);
  const [grantOpen, setGrantOpen] = useState(false);
  const generationRef = useRef(0);
  const refreshRequestRef = useRef(0);
  const tokensRef = useRef<Record<string, string>>({});
  const [reauthorizeRequest, setReauthorizeRequest] = useState(0);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const sectionsRef = useRef<HTMLDivElement>(null);
  const socket = useCollaborationSocket(collabUrl);
  tokensRef.current = tokens;

  const refreshTree = useCallback(async () => {
    if (treeId === '') return;
    const generation = generationRef.current;
    const request = ++refreshRequestRef.current;
    try {
      const next = await getProjectedDocumentTree(treeId);
      if (generationRef.current === generation && refreshRequestRef.current === request) {
        setSnapshot(next);
        setError(null);
      }
    } catch (cause) {
      if (generationRef.current === generation && refreshRequestRef.current === request) {
        setError(treeAuthoringErrorMessage(cause));
      }
    }
  }, [treeId]);

  const requestReauthorization = useCallback(() => {
    setReauthorizeRequest((value) => value + 1);
  }, []);
  const authoring = useTreeAuthoring({
    treeId,
    snapshot,
    generation: authorizationGeneration,
    refresh: refreshTree,
    onAuthorizationExpired: requestReauthorization,
  });

  useEffect(() => {
    if (snapshot === null) return;
    setSelectedNodeId((current) => preserveTreeSelection({
      selectedNodeId: current,
      scrollTop: sectionsRef.current?.scrollTop ?? 0,
    }, snapshot).selectedNodeId);
  }, [snapshot]);

  useEffect(() => {
    const generation = ++generationRef.current;
    ++refreshRequestRef.current;
    const streamController = new AbortController();
    let reauthorizeTimer: ReturnType<typeof setTimeout> | null = null;
    setSnapshot(null);
    setGrantConfig(null);
    setTokens({});
    setSelectedNodeId(null);
    setAuthMode(null);
    setHistoryOpen(false);
    setGrantOpen(false);
    setRemoveNodeId(null);
    setStatus('connecting');
    setError(null);
    setLoadState('loading');
    const active = () => generationRef.current === generation;
    const scopedRequests = new Map<string, number>();
    type RecipientSession = {binding: Binding; token: string};
    const replaceScopedProjection = (session: RecipientSession, projection: ProjectedDocumentTreeSnapshot): void => {
      if (
        projection.scope !== 'section' ||
        projection.target?.nodeId !== session.binding.nodeId ||
        projection.target.documentId !== session.binding.documentId
      ) return;
      setSnapshot((current) => {
        if (current === null || current.scope !== 'section') return current;
        const nodes = [
          ...current.nodes.filter((node) => node.id !== session.binding.nodeId),
          ...projection.nodes,
        ];
        const order = new Map(scoped?.bindings.map((binding, index) => [binding.nodeId, index]) ?? []);
        nodes.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
        return {...current, rootId: null, nodes};
      });
    };
    const refreshScopedProjection = async (session: RecipientSession): Promise<void> => {
      const request = (scopedRequests.get(session.binding.nodeId) ?? 0) + 1;
      scopedRequests.set(session.binding.nodeId, request);
      try {
        const projection = await getProjectedDocumentTree(treeId, session.token);
        if (active() && scopedRequests.get(session.binding.nodeId) === request) {
          replaceScopedProjection(session, projection);
          setError(null);
        }
      } catch (cause) {
        if (!active() || scopedRequests.get(session.binding.nodeId) !== request) return;
        if (cause instanceof ApiError && cause.status === 401) {
          setReauthorizeRequest((value) => value + 1);
        } else if (cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) {
          // A lost direct binding is just as revoked as an empty projection.
          replaceScopedProjection(session, {
            scope: 'section',
            target: {treeId, ...session.binding},
            rootId: null,
            nodes: [],
          });
        } else {
          setError(treeAuthoringErrorMessage(cause));
        }
      }
    };

    void (async () => {
      if (treeId === '') {
        if (active()) {
          setError('The tree id is missing.');
          setLoadState('error');
        }
        return;
      }
      try {
        const config = await getAuthConfig();
        const parameters = new URLSearchParams(window.location.search);
        const bucket = parameters.get('bucket') ?? 'default';
        const prefix = parameters.get('prefix') ?? '';
        const own = grant(treeId, bucket, prefix, 'owner');
        let next: ProjectedDocumentTreeSnapshot;
        const recipients: RecipientSession[] = [];
        if (config.mode === 'dev' && scoped !== null) {
          const projections: ProjectedDocumentTreeSnapshot[] = [];
          for (const binding of scoped.bindings) {
            const sectionGrant = grant(treeId, bucket, prefix, scoped.role, binding);
            const token = (await createScopedDevToken(bucket, prefix, scoped.role, user.name, [sectionGrant])).token;
            if (!active()) return;
            setApiAccessToken(token);
            recipients.push({binding, token});
            projections.push(await getProjectedDocumentTree(treeId, token));
          }
          next = {
            scope: 'section', target: {treeId}, rootId: null,
            nodes: projections.flatMap((projection) => projection.nodes),
          };
        } else {
          if (config.mode === 'dev') {
            const token = (await createDevToken(treeId, 'owner', user.name, {treeGrants: [own]})).token;
            if (!active()) return;
            setApiAccessToken(token);
          }
          next = await getProjectedDocumentTree(treeId);
        }
        if (!active()) return;
        setAuthMode(config.mode);
        setGrantConfig({bucket, prefix, role: scoped?.role ?? 'owner', ownerGrant: own, scoped});
        setSnapshot(next);
        setSelectedNodeId(next.rootId ?? next.nodes[0]?.id ?? null);
        setLoadState('ready');
        // Dev tokens expire after fifteen minutes. Re-enter the canonical mint
        // path before expiry; production refresh belongs to the OIDC client.
        if (config.mode === 'dev' && import.meta.env.DEV) {
          reauthorizeTimer = setTimeout(() => {
            if (active()) setReauthorizeRequest((value) => value + 1);
          }, 14 * 60_000);
        }

        if (scoped === null) {
          const coalescer = createTreeEventCoalescer((messages) => {
            if (!active()) return;
            for (const message of messages) {
              if (message.kind === 'reset') {
                ++refreshRequestRef.current;
                setSnapshot(message.snapshot);
                setError(null);
              }
            }
            if (messages.some((message) => message.kind !== 'reset')) void refreshTree();
          });
          void subscribeTreeEvents({
            documentIds: [treeId],
            signal: streamController.signal,
            onError(message) {
              if (!active()) return;
              setError(message);
              if (/session expired/i.test(message)) {
                setReauthorizeRequest((value) => value + 1);
              }
            },
            onReady() {
              if (active()) void refreshTree();
            },
            onMessage(message) {
              if (active()) coalescer.push(message);
            },
          }).finally(() => coalescer.close());
        } else {
          // Recipient grants are single-binding for tree reads. Preserve one
          // independent opaque cursor/coalescer per bound row; never let one
          // recipient snapshot erase or impersonate another binding.
          for (const recipient of recipients) {
            const coalescer = createTreeEventCoalescer((messages) => {
              if (!active()) return;
              for (const message of messages) {
                if (message.kind === 'reset' && message.snapshot.scope === 'section') {
                  replaceScopedProjection(recipient, message.snapshot);
                  setError(null);
                }
              }
              if (messages.some((message) => message.kind === 'invalidate')) {
                void refreshScopedProjection(recipient);
              }
            });
            void subscribeTreeEvents({
              documentIds: [treeId],
              accessToken: recipient.token,
              signal: streamController.signal,
              onError(message) {
                if (!active()) return;
                setError(message);
                if (/session expired/i.test(message)) {
                  setReauthorizeRequest((value) => value + 1);
                }
              },
              onReady() {
                if (active()) void refreshScopedProjection(recipient);
              },
              onDisconnect() {
                // Revoked bindings may be closed before another snapshot is
                // deliverable. Re-read that exact grant to remove stale rows.
                if (active()) void refreshScopedProjection(recipient);
              },
              onMessage(message) {
                if (active()) coalescer.push(message);
              },
            }).finally(() => coalescer.close());
          }
        }
      } catch (cause) {
        if (active()) {
          setSnapshot(null);
          setTokens({});
          setError(treeAuthoringErrorMessage(cause));
          setLoadState('error');
        }
      }
    })();
    return () => {
      if (active()) ++generationRef.current;
      ++refreshRequestRef.current;
      if (reauthorizeTimer !== null) clearTimeout(reauthorizeTimer);
      streamController.abort();
      setApiAccessToken(null);
    };
  }, [refreshTree, scoped, treeId, user.name, reauthorizeRequest]);

  useEffect(() => {
    let cancelled = false;
    const generation = generationRef.current;
    if (authMode !== 'dev' || snapshot === null || grantConfig === null) {
      tokensRef.current = {};
      setTokens({});
      return () => { cancelled = true; };
    }
    setAuthorizationGeneration((value) => value + 1);
    // Only the selected editor mounts. Do not mint dozens of unused provider
    // tokens for a 128-row outline (and never request a nullable host token).
    const providerNodes = selectedNodeId === null
      ? []
      : snapshot.nodes.filter((node) => node.id === selectedNodeId);
    const plan = planContentTokens(providerNodes, tokensRef.current);
    tokensRef.current = plan.tokens;
    setTokens(plan.tokens);
    if (plan.missingContentDocumentIds.length > 0) {
      void (async () => {
        try {
          const batches = grantConfig.scoped === null ? [] : planScopedProviderGrants(
            treeId, grantConfig.bucket, grantConfig.prefix, grantConfig.scoped.role,
            grantConfig.scoped.bindings,
          );
          const entries = await Promise.all(plan.missingContentDocumentIds.map(async (documentId) => {
            const bindingIndex = grantConfig.scoped?.bindings.findIndex((binding) => binding.documentId === documentId) ?? -1;
            const grants = grantConfig.scoped === null
              ? [grantConfig.ownerGrant]
              : bindingIndex >= 0 ? batches[Math.floor(bindingIndex / 8)]?.treeGrants ?? [] : [];
            if (grants.length === 0) throw new Error('No canonical section grant is available.');
            const token = (await createDevToken(documentId, grantConfig.role, user.name, {treeGrants: grants})).token;
            return [documentId, token] as const;
          }));
          const currentPlan = planContentTokens(providerNodes, tokensRef.current);
          const visible = new Set(currentPlan.missingContentDocumentIds);
          const admitted = entries.filter(([documentId]) => visible.has(documentId) || currentPlan.tokens[documentId] !== undefined);
          if (!cancelled && generationRef.current === generation) {
            const next = {...currentPlan.tokens, ...Object.fromEntries(admitted)};
            tokensRef.current = next;
            setTokens(next);
          }
        } catch (cause) {
          if (!cancelled && generationRef.current === generation) {
            setError(`Could not authorize section editors. ${treeAuthoringErrorMessage(cause)}`);
          }
        }
      })();
    }
    return () => { cancelled = true; };
  }, [authMode, grantConfig, selectedNodeId, snapshot, treeId, user.name]);

  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
    historyButtonRef.current?.focus();
  }, []);
  const selected = snapshot?.nodes.find((node) => node.id === selectedNodeId) ?? null;
  // A rejected collaboration token (for example after a dev-server restart
  // changed its signing key) is retried in place. Re-mint only the mounted
  // document and hand the provider the fresh token.
  const refreshContentToken = useCallback(async (documentId: string): Promise<string | undefined> => {
    if (authMode !== 'dev' || grantConfig === null) return undefined;
    let grants: TreeGrant[];
    if (grantConfig.scoped === null) {
      grants = [grantConfig.ownerGrant];
    } else {
      const bindingIndex = grantConfig.scoped.bindings.findIndex((binding) => binding.documentId === documentId);
      if (bindingIndex < 0) return undefined;
      const batches = planScopedProviderGrants(
        treeId, grantConfig.bucket, grantConfig.prefix, grantConfig.scoped.role, grantConfig.scoped.bindings,
      );
      grants = batches[Math.floor(bindingIndex / 8)]?.treeGrants ?? [];
    }
    if (grants.length === 0) return undefined;
    const {token} = await createDevToken(documentId, grantConfig.role, user.name, {treeGrants: grants});
    setTokens((current) => {
      const next = {...current, [documentId]: token};
      tokensRef.current = next;
      return next;
    });
    return token;
  }, [authMode, grantConfig, treeId, user.name]);
  const selectedContentDocumentId = selected?.contentDocumentId ?? null;
  const refreshSelectedToken = selectedContentDocumentId === null
    ? undefined
    : () => refreshContentToken(selectedContentDocumentId);
  const canManageTree = snapshot?.treeVersion !== undefined && snapshot.nodes.some((node) =>
    node.capabilities?.manage_tree === true && node.authoring !== undefined,
  );
  const currentVersion = snapshot?.treeVersion;
  const onAdd = useCallback(async (request: Parameters<typeof authoring.add>[0]) => {
    const result = await authoring.add(request);
    if (result !== null) setSelectedNodeId(result.node.id);
  }, [authoring.add]);
  const onRemove = useCallback(async (nodeId: string) => {
    const result = await authoring.remove(nodeId);
    if (result !== null) setRemoveNodeId(null);
  }, [authoring.remove]);

  return (
    <main className="page tree-spike-page">
      <Link className="tree-spike-back" to="/">← Documents</Link>
      <header className="tree-spike-header">
        <div>
          <h1>Document tree</h1>
          <p className="tree-spike-subtitle">Accessible, template-driven outline authoring.</p>
        </div>
        <div className="tree-spike-controls">
          {canManageTree && loadState === 'ready' ? (
            <>
              <button ref={historyButtonRef} type="button" className="button button-small" onClick={() => setHistoryOpen(true)} aria-expanded={historyOpen} aria-controls="tree-history-panel">History</button>
              <button type="button" className="button button-small" onClick={() => setGrantOpen(true)}>Review migration grants</button>
            </>
          ) : null}
          {currentVersion !== undefined ? <span className="tree-spike-version">tree v{currentVersion}</span> : null}
        </div>
      </header>

      {loadState === 'loading' ? <p className="tree-spike-message" role="status">Loading the filtered tree…</p> : null}
      {loadState === 'error' ? <p className="tree-spike-message tree-spike-error" role="alert">{error ?? 'Could not open this tree.'}</p> : null}
      {loadState === 'ready' && error !== null ? <p className="tree-spike-message tree-spike-error" role="alert">{error}</p> : null}

      {loadState === 'ready' && snapshot !== null ? (
        <div className="tree-spike-layout">
          <aside className="tree-spike-outline">
            <TreeOutline
              snapshot={snapshot}
              selectedNodeId={selectedNodeId}
              busy={authoring.busy}
              notice={removeNodeId === null && !grantOpen ? authoring.error : null}
              onSelect={setSelectedNodeId}
              onAdd={(request) => void onAdd(request)}
              onRename={(nodeId, label) => void authoring.rename(nodeId, label)}
              onMove={(request) => void authoring.move(request)}
              onRemove={setRemoveNodeId}
            />
          </aside>
          <div className="tree-spike-sections" ref={sectionsRef}>
            {selected === null ? <p className="tree-spike-message">Select a bound section.</p> : (
              <section key={selected.id} className="tree-spike-section" data-content-node-id={selected.id}>
                <header>
                  <div><h2>{selected.label}</h2><p className="tree-spike-hint">section <code>{selected.id}</code></p></div>
                  <span className="tree-spike-status" aria-live="polite">{status}</span>
                </header>
                {selected.contentDocumentId === null ? (
                  <div className="tree-host-content" data-host-type={selected.content?.kind === 'host' ? selected.content.hostType : undefined}>
                    <p>Host section content is rendered by its authorized host.</p>
                    {selected.content?.kind === 'host' ? <code>{JSON.stringify(selected.content.hostConfig)}</code> : null}
                  </div>
                ) : tokens[selected.contentDocumentId] === undefined ? (
                  <p className="tree-spike-hint" role="status">Connecting section editor…</p>
                ) : socket !== null ? (
                  <div className="editor-card">
                    <CollaborativeEditor
                      documentId={selected.contentDocumentId}
                      collabUrl={collabUrl}
                      collaborationSocket={socket}
                      accessToken={tokens[selected.contentDocumentId]}
                      refreshAccessToken={refreshSelectedToken}
                      authorizationGeneration={authorizationGeneration}
                      readOnly={!canEditTreeContent(selected)}
                      user={user}
                      placeholder={`Write ${selected.label.toLowerCase()}…`}
                      className="collab-editor"
                      onStatusChange={setStatus}
                    />
                  </div>
                ) : <p role="status">Connecting section editor…</p>}
              </section>
            )}
          </div>
        </div>
      ) : null}

      {removeNodeId !== null && snapshot !== null ? (
        <RemoveNodeDialog
          snapshot={snapshot}
          nodeId={removeNodeId}
          busy={authoring.busy}
          error={authoring.error}
          onCancel={() => setRemoveNodeId(null)}
          onConfirm={(nodeId) => void onRemove(nodeId)}
        />
      ) : null}
      {grantOpen && canManageTree ? (
        <GrantReviewDialog
          preview={authoring.grantPreview}
          busy={authoring.busy}
          error={authoring.error}
          onCancel={() => {
            setGrantOpen(false);
            authoring.clearGrantPreview();
          }}
          onPreview={(target) => void authoring.previewGrants(target)}
          onApprove={(approval) => void authoring.approveGrants(approval).then((result) => {
            if (result !== null) setGrantOpen(false);
          })}
        />
      ) : null}
      {canManageTree && snapshot !== null && currentVersion !== undefined ? (
        <TreeHistoryPanel
          treeId={treeId}
          currentVersion={currentVersion}
          currentSnapshot={snapshot}
          open={historyOpen}
          onClose={closeHistory}
          onRestored={() => void refreshTree()}
        />
      ) : null}
    </main>
  );
}
