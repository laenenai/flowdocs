import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Link, useParams} from 'react-router-dom';
import {
  CollaborativeEditor,
  useCollaborationSocket,
  type EditorStatus,
} from 'flowdoc';
import {
  createDevToken,
  getAuthConfig,
  getDocumentAccess,
  getDocumentTree,
  getErrorMessage,
  setApiAccessToken,
  type AuthMode,
  type DocumentRole,
  type DocumentTreeSnapshot,
} from '../api';
import {
  canEditContent,
  outlineRows,
  planContentTokens,
  sectionAnchorId,
} from '../tree';
import {subscribeTreeEvents} from '../tree-events';
import {useLocalUser} from '../useLocalUser';
import {TreeHistoryPanel} from './TreeHistoryPanel';

const DEFAULT_COLLAB_URL = 'ws://localhost:1234';
const collabUrl =
  import.meta.env.VITE_COLLAB_URL?.trim() || DEFAULT_COLLAB_URL;

/**
 * Dev tokens live for one hour; refresh well before expiry. The editor also
 * re-authenticates on demand when a rejected token arrives, which covers a
 * dev-server restart (new in-memory signing keypair) without a reload.
 */
const DEV_TOKEN_REFRESH_MS = 30 * 60 * 1000;

type LoadState = 'loading' | 'ready' | 'error';

export function TreePage() {
  const {id} = useParams<{id: string}>();
  const treeId = id ?? '';
  const {user} = useLocalUser();
  const [snapshot, setSnapshot] = useState<DocumentTreeSnapshot | null>(null);
  const [role, setRole] = useState<DocumentRole>('viewer');
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const tokensRef = useRef<Record<string, string>>({});
  tokensRef.current = tokens;
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<EditorStatus>('connecting');
  const [historyOpen, setHistoryOpen] = useState(false);
  const generationRef = useRef(0);
  const refreshRequestRef = useRef(0);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const socket = useCollaborationSocket(collabUrl);

  const refreshTree = useCallback(async () => {
    if (treeId === '') {
      return;
    }
    const generation = generationRef.current;
    const request = ++refreshRequestRef.current;
    try {
      const next = await getDocumentTree(treeId);
      if (
        generationRef.current === generation &&
        refreshRequestRef.current === request
      ) {
        setSnapshot(next);
        setError(null);
      }
    } catch (cause) {
      if (
        generationRef.current === generation &&
        refreshRequestRef.current === request
      ) {
        setError(`Could not refresh the tree. ${getErrorMessage(cause)}`);
      }
    }
  }, [treeId]);

  useEffect(() => {
    const generation = ++generationRef.current;
    ++refreshRequestRef.current;
    const streamController = new AbortController();

    setSnapshot(null);
    setTokens({});
    setRole('viewer');
    setAuthMode(null);
    setHistoryOpen(false);
    setStatus('connecting');
    setError(null);
    setLoadState('loading');

    const active = () => generationRef.current === generation;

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
        if (config.mode === 'dev') {
          const token = (
            await createDevToken(treeId, 'owner', user.name)
          ).token;
          if (!active()) {
            return;
          }
          setApiAccessToken(token);
        }
        if (!active()) {
          return;
        }

        const [access, tree] = await Promise.all([
          getDocumentAccess(treeId),
          getDocumentTree(treeId),
        ]);
        if (!active()) {
          return;
        }

        setAuthMode(config.mode);
        setRole(access.role);
        setSnapshot(tree);
        setLoadState('ready');

        void subscribeTreeEvents({
          documentIds: [treeId],
          signal: streamController.signal,
          onReady() {
            if (active()) {
              void refreshTree();
            }
          },
          onMessage(message) {
            if (!active()) {
              return;
            }
            if (message.kind === 'reset') {
              ++refreshRequestRef.current;
              setSnapshot(message.snapshot);
              setError(null);
            } else {
              void refreshTree();
            }
          },
        });
      } catch (cause) {
        if (active()) {
          setSnapshot(null);
          setTokens({});
          setError(getErrorMessage(cause));
          setLoadState('error');
        }
      }
    })();

    return () => {
      if (active()) {
        ++generationRef.current;
      }
      ++refreshRequestRef.current;
      streamController.abort();
      setApiAccessToken(null);
    };
  }, [refreshTree, treeId, user.name]);

  useEffect(() => {
    let cancelled = false;
    if (authMode !== 'dev' || snapshot === null) {
      tokensRef.current = {};
      setTokens({});
      return () => {
        cancelled = true;
      };
    }

    const plan = planContentTokens(snapshot.nodes, tokensRef.current);
    tokensRef.current = plan.tokens;
    setTokens(plan.tokens);
    if (plan.missingContentDocumentIds.length > 0) {
      void (async () => {
        try {
          const entries = await Promise.all(
            plan.missingContentDocumentIds.map(async (documentId) => [
              documentId,
              (await createDevToken(documentId, role, user.name)).token,
            ] as const),
          );
          if (!cancelled) {
            // A newer snapshot cancels this effect. Merge only into documents
            // that are still visible so surviving editors keep their session.
            const current = planContentTokens(
              snapshot.nodes,
              tokensRef.current,
            );
            const next = {
              ...current.tokens,
              ...Object.fromEntries(entries),
            };
            tokensRef.current = next;
            setTokens(next);
          }
        } catch (cause) {
          if (!cancelled) {
            setError(`Could not authorize section editors. ${getErrorMessage(cause)}`);
          }
        }
      })();
    }

    return () => {
      cancelled = true;
    };
  }, [authMode, role, snapshot, user.name]);

  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
    historyButtonRef.current?.focus();
  }, []);

  // The outline links navigate by hash, so the hash is the current section.
  const [currentHash, setCurrentHash] = useState('');
  const pendingHashRef = useRef<string | null>(null);
  useEffect(() => {
    const readHash = () => {
      const hash = window.location.hash;
      pendingHashRef.current = hash === '' ? null : hash;
      setCurrentHash(hash);
    };
    readHash();
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, []);

  const rows = snapshot === null ? [] : outlineRows(snapshot.nodes);
  const sections = snapshot?.nodes ?? [];

  /**
   * Re-mints every live token on the page (the tree/API token and each
   * section editor's token). The editors pick up changed tokens in place and
   * re-authenticate without reconnecting or losing unsynced edits.
   */
  const refreshAllTokens = useCallback(async () => {
    if (authMode !== 'dev' || treeId === '') {
      return;
    }
    const ids = [
      ...new Set(
        (snapshot?.nodes ?? []).map((node) => node.contentDocumentId),
      ),
    ];
    const [tree, ...entries] = await Promise.all([
      createDevToken(treeId, 'owner', user.name),
      ...ids.map(async (documentId) => {
        const {token} = await createDevToken(documentId, role, user.name);
        return [documentId, token] as const;
      }),
    ]);
    setApiAccessToken(tree.token);
    const next = {...tokensRef.current, ...Object.fromEntries(entries)};
    tokensRef.current = next;
    setTokens(next);
  }, [authMode, role, snapshot, treeId, user.name]);

  useEffect(() => {
    if (authMode !== 'dev' || treeId === '') {
      return;
    }
    const refresh = () => {
      void refreshAllTokens().catch((cause: unknown) => {
        setError(`Could not refresh access tokens. ${getErrorMessage(cause)}`);
      });
    };
    const timer = window.setInterval(refresh, DEV_TOKEN_REFRESH_MS);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refresh();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [authMode, refreshAllTokens, treeId]);

  const refreshTokenFor = useMemo(() => {
    const callbacks = new Map<string, () => Promise<string | undefined>>();
    for (const section of sections) {
      callbacks.set(section.contentDocumentId, async () => {
        if (authMode !== 'dev') {
          return undefined;
        }
        const {token} = await createDevToken(
          section.contentDocumentId,
          role,
          user.name,
        );
        setTokens((current) => {
          const next = {...current, [section.contentDocumentId]: token};
          tokensRef.current = next;
          return next;
        });
        return token;
      });
    }
    return callbacks;
  }, [authMode, role, sections, user.name]);

  useEffect(() => {
    const hash = pendingHashRef.current;
    if (hash === null || hash !== currentHash) {
      return;
    }
    const target = document.getElementById(hash.slice(1));
    if (target !== null) {
      target.scrollIntoView();
      const box = target.getBoundingClientRect();
      const scrollMarginTop = Number.parseFloat(
        window.getComputedStyle(target).scrollMarginTop,
      );
      const editorsReady = sections.every((section) =>
        document
          .getElementById(sectionAnchorId(section.id))
          ?.querySelector('[contenteditable]'),
      );
      const atDocumentEnd =
        window.scrollY >=
        document.documentElement.scrollHeight - window.innerHeight - 1;
      if (
        (window.scrollY === 0 && box.top >= 0 && box.top < window.innerHeight) ||
        (editorsReady &&
          (box.top <= scrollMarginTop + 1 ||
            (atDocumentEnd && box.top >= 0 && box.top < window.innerHeight)))
      ) {
        // Editors can grow after their section first mounts. Keep retrying
        // until the scroll really reaches the target, then leave later
        // snapshots (and the reader's own scrolling) alone.
        pendingHashRef.current = null;
      }
    }
  });

  return (
    <main className="page tree-spike-page">
      <Link className="tree-spike-back" to="/">
        ← Documents
      </Link>

      <header className="tree-spike-header">
        <div>
          <h1>Document tree</h1>
          <p className="tree-spike-subtitle">
            One shared, live outline with an editor for every visible section.
          </p>
        </div>
        <div className="tree-spike-controls">
          {role === 'owner' && loadState === 'ready' ? (
            <button
              ref={historyButtonRef}
              type="button"
              className="button button-small"
              onClick={() => setHistoryOpen(true)}
              aria-expanded={historyOpen}
              aria-controls="tree-history-panel"
            >
              History
            </button>
          ) : null}
          {snapshot !== null ? (
            <span className="tree-spike-version">
              tree v{snapshot.treeVersion} · {role}
            </span>
          ) : null}
        </div>
      </header>

      {loadState === 'loading' ? (
        <p className="tree-spike-message" role="status">
          Loading the filtered tree…
        </p>
      ) : null}
      {loadState === 'error' ? (
        <p className="tree-spike-message tree-spike-error" role="alert">
          {error ?? 'Could not open this tree.'}
        </p>
      ) : null}
      {loadState === 'ready' && error !== null ? (
        <p className="tree-spike-message tree-spike-error" role="alert">
          {error}
        </p>
      ) : null}

      {loadState === 'ready' && snapshot !== null ? (
        <div className="tree-spike-layout">
          <aside className="tree-spike-outline" aria-label="Filtered outline">
            <h2>Filtered outline</h2>
            <p className="tree-spike-hint">
              {rows.length} visible node{rows.length === 1 ? '' : 's'}
            </p>
            <ul>
              {rows.map(({node, depth}) => (
                <li
                  key={node.id}
                  className="tree-spike-node"
                  style={{paddingLeft: `${depth * 16}px`}}
                >
                  <a
                    className="tree-spike-node-label"
                    href={`#${sectionAnchorId(node.id)}`}
                    aria-current={
                      currentHash === `#${sectionAnchorId(node.id)}`
                        ? 'true'
                        : undefined
                    }
                  >
                    {node.label}
                  </a>
                  <span className="tree-spike-node-position">
                    #{node.position}
                  </span>
                </li>
              ))}
            </ul>
          </aside>

          <div className="tree-spike-sections">
            {sections.length === 0 ? (
              <p className="tree-spike-message">
                This tree has no visible section content.
              </p>
            ) : null}
            {socket !== null
              ? sections.map((section) => (
                  <section
                    key={section.id}
                    id={sectionAnchorId(section.id)}
                    className="tree-spike-section"
                  >
                    <header>
                      <div>
                        <h2>{section.label}</h2>
                        <p className="tree-spike-hint">
                          section <code>{section.id}</code>
                        </p>
                      </div>
                      <span className="tree-spike-status" aria-live="polite">
                        {status}
                      </span>
                    </header>
                    <div className="editor-card">
                      {authMode === 'dev' &&
                      tokens[section.contentDocumentId] === undefined ? (
                        <p className="tree-spike-hint" role="status">
                          Connecting section editor…
                        </p>
                      ) : (
                        <CollaborativeEditor
                          documentId={section.contentDocumentId}
                          collabUrl={collabUrl}
                          collaborationSocket={socket}
                          accessToken={tokens[section.contentDocumentId]}
                          refreshAccessToken={refreshTokenFor.get(
                            section.contentDocumentId,
                          )}
                          readOnly={!canEditContent(role)}
                          user={user}
                          placeholder={`Write ${section.label.toLowerCase()}…`}
                          className="collab-editor"
                          onStatusChange={setStatus}
                        />
                      )}
                    </div>
                  </section>
                ))
              : sections.length > 0 ? (
                  <p className="tree-spike-message" role="status">
                    Connecting section editors…
                  </p>
                ) : null}
          </div>
        </div>
      ) : null}

      {role === 'owner' && snapshot !== null ? (
        <TreeHistoryPanel
          treeId={treeId}
          currentVersion={snapshot.treeVersion}
          currentSnapshot={snapshot}
          open={historyOpen}
          onClose={closeHistory}
          onRestored={() => void refreshTree()}
        />
      ) : null}
    </main>
  );
}
