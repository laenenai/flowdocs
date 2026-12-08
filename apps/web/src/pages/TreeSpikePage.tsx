import {useEffect, useRef, useState} from 'react';
import {Link, useSearchParams} from 'react-router-dom';
import {
  CollaborativeEditor,
  type EditorStatus,
} from 'flowdoc';

import {
  createDevToken,
  getAuthConfig,
  getDocumentTree,
  getErrorMessage,
  type DocumentRole,
  type DocumentTreeSnapshot,
} from '../api';
import {outlineRows, sectionAnchorId} from '../tree';

const DEFAULT_COLLAB_URL = 'ws://localhost:1234';
const collabUrl =
  import.meta.env.VITE_COLLAB_URL?.trim() || DEFAULT_COLLAB_URL;

type LoadState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * Manual Phase 0 spike page.
 *
 * It renders exactly the filtered snapshot the server sends: hidden subtrees
 * are absent, not masked. The section editors are real FlowDoc editors, but
 * each `CollaborativeEditor` still owns its own Hocuspocus connection.
 * Moving the shared `HocuspocusProviderWebsocket` through the editor wrapper
 * is the Phase 1 change; the provider-level proof lives in
 * `scripts/tree-shared-socket-spike.mjs`.
 */
export function TreeSpikePage() {
  const [params] = useSearchParams();
  const treeId = params.get('tree')?.trim() ?? '';
  const [role, setRole] = useState<DocumentRole>('owner');
  const [snapshot, setSnapshot] = useState<DocumentTreeSnapshot | null>(null);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [loadState, setLoadState] = useState<LoadState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<EditorStatus>('connecting');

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

  useEffect(() => {
    if (treeId === '') {
      setSnapshot(null);
      setTokens({});
      setLoadState('idle');
      setError(null);
      return;
    }

    let cancelled = false;
    setLoadState('loading');
    setError(null);

    void (async () => {
      try {
        const config = await getAuthConfig();
        let treeToken: string | undefined;
        if (config.mode === 'dev') {
          treeToken = (
            await createDevToken(treeId, role, `Tree spike ${role}`)
          ).token;
        }

        const tree = await getDocumentTree(treeId, treeToken);
        if (cancelled) {
          return;
        }

        const nextTokens: Record<string, string> = {};
        if (config.mode === 'dev') {
          for (const section of tree.nodes) {
            nextTokens[section.contentDocumentId] = (
              await createDevToken(
                section.contentDocumentId,
                role,
                `Tree spike ${role}`,
              )
            ).token;
          }
        }
        if (cancelled) {
          return;
        }

        setSnapshot(tree);
        setTokens(nextTokens);
        setLoadState('ready');
      } catch (cause) {
        if (cancelled) {
          return;
        }
        setSnapshot(null);
        setTokens({});
        setLoadState('error');
        setError(getErrorMessage(cause));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [role, treeId]);

  const rows = snapshot === null ? [] : outlineRows(snapshot.nodes);
  const sections = snapshot?.nodes ?? [];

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
        // Consume the fragment once its final editor layout has reached the
        // target. Later snapshots must not pull the reader back to it.
        pendingHashRef.current = null;
      }
    }
  });

  return (
    <main className="tree-spike-page">
      <Link className="tree-spike-back" to="/">
        ← Documents
      </Link>

      <header className="tree-spike-header">
        <div>
          <h1>Document tree spike</h1>
          <p className="tree-spike-subtitle">
            A manual view of one filtered section tree and an editor for every
            visible section.
          </p>
        </div>
        <div className="tree-spike-controls">
          <label className="tree-spike-role">
            View as
            <select
              value={role}
              onChange={(event) => setRole(event.target.value as DocumentRole)}
            >
              <option value="owner">Owner</option>
              <option value="viewer">Viewer</option>
            </select>
          </label>
          {snapshot !== null ? (
            <span className="tree-spike-version">
              tree v{snapshot.treeVersion}
            </span>
          ) : null}
        </div>
      </header>

      <p className="tree-spike-note">
        <strong>Phase 0 limitation.</strong> The outline is the server&apos;s
        filtered snapshot: hidden subtrees are absent, never masked. Each
        editor below still opens its own Hocuspocus connection; routing all
        visible sections through one shared socket is the Phase 1 editor
        wrapper change, proven at the provider layer by{' '}
        <code>scripts/tree-shared-socket-spike.mjs</code>. Switch{' '}
        <strong>View as</strong> to <em>Viewer</em> to confirm hidden nodes
        disappear with no gap or placeholder.
      </p>

      {treeId === '' ? (
        <section className="tree-spike-empty">
          <h2>No tree selected</h2>
          <p>
            Open this page with <code>?tree=&lt;document-id&gt;</code> after
            seeding a tree. The multi-instance harness creates one:
          </p>
          <pre>node scripts/tree-multi-instance-e2e.mjs</pre>
        </section>
      ) : null}

      {loadState === 'loading' ? (
        <p className="tree-spike-message">Loading the filtered tree…</p>
      ) : null}

      {loadState === 'error' ? (
        <p className="tree-spike-message tree-spike-error" role="alert">
          {error}
        </p>
      ) : null}

      {loadState === 'ready' && snapshot !== null ? (
        <div className="tree-spike-layout">
          <aside className="tree-spike-outline">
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
            {sections.map((section) => (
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
                  <span className="tree-spike-status">{status}</span>
                </header>
                <div className="editor-card">
                  <CollaborativeEditor
                    documentId={section.contentDocumentId}
                    collabUrl={collabUrl}
                    accessToken={tokens[section.contentDocumentId]}
                    readOnly={role === 'viewer'}
                    user={{name: `Tree spike ${role}`, color: '#2563eb'}}
                    placeholder={`Write ${section.label.toLowerCase()}…`}
                    onStatusChange={setStatus}
                  />
                </div>
              </section>
            ))}
          </div>
        </div>
      ) : null}
    </main>
  );
}
