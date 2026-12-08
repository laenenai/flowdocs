import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ApiError,
  createDevToken,
  exportFlowdoc,
  fetchDocumentAsset,
  getAuthConfig,
  getDocument,
  getDocumentMarkdown,
  getErrorMessage,
  renameDocument,
  setApiAccessToken,
  updateDocumentMarkdown,
  uploadDocumentAsset,
  type AuthMode,
  type DocumentSummary,
  type FlowdocProfile,
} from '../api';
import { formatDateTime, formatRelativeTime } from '../time';
import { useLocalUser } from '../useLocalUser';
import { useRequirements } from '../useRequirements';
import { HistoryDrawer } from './HistoryDrawer';
import {
  CollaborativeEditor,
  createHttpCommentsAdapter,
  createHttpTranslationAdapter,
  SideBySideTranslation,
  type AssetsConfig,
  type BlockPolicyMap,
  type CommandsConfig,
  type EditorStatus,
  type HostAnchorConfig,
  type HostAnchorPayload,
  type MentionsConfig,
  type SectionPolicyMap,
} from 'flowdoc';
import {AnchorPicker} from '../AnchorPicker';
import {RequirementsPanel} from '../components/RequirementsPanel';
import {ANCHOR_TYPES,ANCHOR_TYPE_IDS} from '../demoAnchors';
import {DemoAnchor} from '../DemoAnchor';
import {flowdocExportDeniedMessage} from '../flowdoc';
import {localizedText, markdownImportAvailability} from '../templates';

const DEFAULT_COLLAB_URL = 'ws://localhost:1234';

/**
 * `?debug=1` turns the developer panel on for the session; `?debug=0` turns it
 * off. The flag is stored so it survives the client-side navigation from the
 * document list to an editor without a query string.
 */
function resolveDebug(): boolean {
  const params = new URLSearchParams(window.location.search);
  if (params.get('debug') === '1') {
    window.localStorage.setItem('flowdoc:debug', '1');
    return true;
  }
  if (params.get('debug') === '0') {
    window.localStorage.removeItem('flowdoc:debug');
    return false;
  }
  return window.localStorage.getItem('flowdoc:debug') === '1';
}

const DEMO_DEBUG = resolveDebug();
const collabUrl = import.meta.env.VITE_COLLAB_URL?.trim() || DEFAULT_COLLAB_URL;

/** Client-side image cap; the server enforces the authoritative limit. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * The sandbox mints one-hour dev tokens. Refresh well before expiry so a
 * healthy session never reaches the auth-failure path; the editor also
 * recovers on demand if the server restarts and invalidates the keypair.
 */
const DEV_TOKEN_REFRESH_MS = 30 * 60 * 1000;

/**
 * Demo people directory. A real host resolves this from its own user service;
 * FlowDoc only ever receives the opaque id and the label shown in the chip.
 */
const DEMO_PEOPLE = [
  {detail: 'Finance', id: 'demo-finance', label: 'Finance Reviewer'},
  {detail: 'Legal', id: 'demo-legal', label: 'Legal Counsel'},
  {detail: 'Security', id: 'demo-security', label: 'Security Lead'},
  {detail: 'Product', id: 'demo-owner', label: 'Document Owner'},
] as const;

const demoMentions: MentionsConfig = {
  search(query) {
    const needle = query.trim().toLowerCase();
    return DEMO_PEOPLE.filter(
      (person) =>
        needle === '' ||
        person.label.toLowerCase().includes(needle) ||
        person.detail.toLowerCase().includes(needle),
    );
  },
};

/**
 * One host-defined slash command. FlowDoc strips the typed `/query` and hands
 * the host a plain-text insertion helper, so the host needs no Lexical import.
 */
const demoCommands: CommandsConfig = {
  items: [
    {
      id: 'date',
      keywords: ['today', 'calendar'],
      label: 'Insert date',
      hint: 'Today',
      run: ({insertText}) => insertText(new Date().toLocaleDateString()),
    },
  ],
};

type LoadState = 'loading' | 'ready' | 'not-found' | 'error';

type PendingAnchor = {
  defaultDisplay: 'inline' | 'block';
  selectedText?: string;
  resolve: (payload: HostAnchorPayload | null) => void;
};

const STATUS_LABEL: Record<EditorStatus, string> = {
  connecting: 'Connecting',
  connected: 'Connected',
  disconnected: 'Disconnected',
  unauthorized: 'Authentication failed',
};

function markdownFilename(title: string): string {
  const cleaned = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .slice(0, 120)
    .replace(/^[.\s]+|[.\s]+$/g, '');

  return `${cleaned || 'document'}.md`;
}

/**
 * FlowDoc export errors stay readable: a 403 means different things per
 * profile (archive needs the owner; content is a plain permission denial),
 * so each gets its own guidance instead of the server's terse message.
 */
function describeFlowdocExportError(
  error: unknown,
  profile: FlowdocProfile,
): string {
  if (error instanceof ApiError && error.status === 403) {
    return flowdocExportDeniedMessage(profile);
  }
  return `FlowDoc export failed. ${getErrorMessage(error)}`;
}

export function DocumentPage() {
  const { id } = useParams<{ id: string }>();
  const { user, setName } = useLocalUser();

  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  const userNameRef = useRef(user.name);

  useEffect(() => {
    userNameRef.current = user.name;
  }, [user.name]);

  /**
   * Re-mints the sandbox token. Passed to the editor so a rejected token
   * (for example after a dev-server restart changes the signing keypair) is
   * refreshed and re-authenticated in place instead of stranding the room.
   */
  const refreshAccessToken = useCallback(async (): Promise<
    string | undefined
  > => {
    if (authMode !== 'dev' || id === undefined) {
      return undefined;
    }
    const {token} = await createDevToken(id, 'owner', userNameRef.current);
    setAccessToken(token);
    setApiAccessToken(token);
    return token;
  }, [authMode, id]);

  useEffect(() => {
    if (authMode !== 'dev' || id === undefined || accessToken === null) {
      return;
    }
    const refresh = () => {
      void refreshAccessToken().catch((error: unknown) => {
        setEditorError(
          `Could not refresh the access token. ${getErrorMessage(error)}`,
        );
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
  }, [accessToken, authMode, id, refreshAccessToken]);

  const authHeaders = useMemo(
    () =>
      accessToken === null
        ? undefined
        : {Authorization: `Bearer ${accessToken}`},
    [accessToken],
  );

  const comments = useMemo(
    () => ({
      adapter: createHttpCommentsAdapter({
        baseUrl: import.meta.env.VITE_API_URL?.trim() ?? '',
        headers: authHeaders,
      }),
      author: {
        id: user.name,
        name: user.name,
        color: user.color,
      },
      pollIntervalMs: 15000,
    }),
    [authHeaders, user.name, user.color],
  );

  const [doc, setDoc] = useState<DocumentSummary | null>(null);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const activeDocumentId = doc?.id;
  // The page mints the document-scoped token before `doc` is set, so the
  // projection only starts once the document is ready. The hook then polls
  // while the tab is visible and refreshes on focus.
  const requirements = useRequirements(activeDocumentId, {
    enabled: loadState === 'ready',
  });
  const importAvailability = markdownImportAvailability(
    requirements.projection,
  );

  // The editor and the checklist share one projection; the editor only needs
  // the policy slice it enforces, mapped to the shape its public props expose.
  const sectionPolicies = useMemo<SectionPolicyMap | undefined>(() => {
    const sections = requirements.projection?.sections;
    if (sections === undefined || sections.length === 0) {
      return undefined;
    }
    return Object.fromEntries(
      sections.map((section) => [
        section.key,
        {
          capabilities: section.capabilities,
          canUnlock: section.canUnlock,
          instructions: localizedText(section.instructions) || null,
          key: section.key,
          label: localizedText(section.label) || section.key,
          requiredMet: section.requiredMet,
          requiredTotal: section.requiredTotal,
        },
      ]),
    );
  }, [requirements.projection]);

  const blockPolicies = useMemo<BlockPolicyMap | undefined>(() => {
    const blocks = requirements.projection?.blocks;
    if (blocks === undefined || blocks.length === 0) {
      return undefined;
    }
    return Object.fromEntries(
      blocks.map((block) => [
        block.blockId,
        {
          blockId: block.blockId,
          instructions: localizedText(block.instructions) || null,
          label: localizedText(block.label) || 'Untitled block',
          locked: block.locked,
        },
      ]),
    );
  }, [requirements.projection]);

  /**
   * The picker is page-owned. A create call parks its resolver here while the
   * modal is open; changing documents resolves it with null so a pending
   * selection can never land in the next document.
   */
  const [pendingAnchor, setPendingAnchor] = useState<PendingAnchor | null>(null);
  const pendingAnchorRef = useRef<PendingAnchor | null>(null);

  const settleAnchorPicker = useCallback(
    (payload: HostAnchorPayload | null) => {
      const pending = pendingAnchorRef.current;
      pendingAnchorRef.current = null;
      setPendingAnchor(null);
      pending?.resolve(payload);
    },
    [],
  );

  const createAnchor = useCallback(
    (context: {
      defaultDisplay?: 'inline' | 'block';
      selectedText?: string;
    }) =>
      new Promise<HostAnchorPayload | null>((resolve) => {
        // Only one picker can be open at a time. A second request cancels the
        // first without touching the document.
        pendingAnchorRef.current?.resolve(null);
        const pending: PendingAnchor = {
          defaultDisplay: context.defaultDisplay ?? 'inline',
          selectedText: context.selectedText,
          resolve,
        };
        pendingAnchorRef.current = pending;
        setPendingAnchor(pending);
      }),
    [],
  );

  const anchors = useMemo<HostAnchorConfig>(
    () => ({
      allowedTypes: ANCHOR_TYPE_IDS,
      allowedRouteIds: ANCHOR_TYPE_IDS,
      allowedOrigins: [{origin: 'https://anchors.example.test',routeIds: ANCHOR_TYPE_IDS}],
      create: createAnchor,
      render: DemoAnchor,
      resolve: async ({ref}) => {
        for (const definition of ANCHOR_TYPES) {
          if (definition.items.some((item) => item.id === ref)) return {routeId: definition.type};
        }
        return null;
      },
    }),
    [createAnchor],
  );

  const assets = useMemo<AssetsConfig | undefined>(() => {
    if (activeDocumentId === undefined) {
      return undefined;
    }
    return {
      maxBytes: MAX_IMAGE_BYTES,
      upload: (file) => uploadDocumentAsset(activeDocumentId, file),
      fetch: (assetId, variant, signal) =>
        fetchDocumentAsset(activeDocumentId, assetId, variant, signal),
    };
  }, [activeDocumentId, accessToken]);

  const [status, setStatus] = useState<EditorStatus>('connecting');
  const [editorError, setEditorError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sideBySide, setSideBySide] = useState(false);

  const translation = useMemo(
    () => ({
      adapter: createHttpTranslationAdapter({
        baseUrl: import.meta.env.VITE_API_URL?.trim() ?? '',
        headers: authHeaders,
      }),
      sourceLanguage: 'en',
      targetLanguage: 'ar',
      languages: [
        { code: 'en', label: 'English' },
        { code: 'ar', label: 'Arabic' },
        { code: 'es', label: 'Spanish' },
        { code: 'fr', label: 'French' },
        { code: 'de', label: 'German' },
      ],
    }),
    [authHeaders],
  );

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const titleCancelRef = useRef(false);

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');

  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [flowdocPanelOpen, setFlowdocPanelOpen] = useState(false);
  const [flowdocProfile, setFlowdocProfile] = useState<FlowdocProfile>('content');
  const [flowdocIncludeHistory, setFlowdocIncludeHistory] = useState(false);
  const [flowdocExporting, setFlowdocExporting] = useState(false);
  const flowdocToggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let cancelled = false;

    setLoadState('loading');
    setLoadError(null);
    setDoc(null);
    setEditingName(false);
    setEditingTitle(false);
    setActionError(null);
    setNotice(null);
    setStatus('connecting');
    setEditorError(null);
    setSideBySide(false);
    setAccessToken(null);
    setAuthMode(null);
    setApiAccessToken(null);
    // Any open FlowDoc panel belongs to the previous document.
    setFlowdocPanelOpen(false);
    setFlowdocProfile('content');
    setFlowdocIncludeHistory(false);
    setFlowdocExporting(false);
    // Any picker left open belongs to the previous document.
    pendingAnchorRef.current?.resolve(null);
    pendingAnchorRef.current = null;
    setPendingAnchor(null);

    if (!id) {
      setLoadState('not-found');
      return;
    }

    const load = async () => {
      try {
        // The sandbox runs against AUTH_MODE=dev. Fetch a real signed token
        // before rendering the editor or issuing document requests, so the
        // same verification path is exercised. In JWT mode the host app is
        // responsible for providing a token.
        const config = await getAuthConfig();
        let token: string | null = null;
        if (config.mode === 'dev') {
          token = (
            await createDevToken(id, 'owner', userNameRef.current)
          ).token;
        }

        if (cancelled) {
          return;
        }

        setAuthMode(config.mode);
        setAccessToken(token);
        setApiAccessToken(token);

        const document = await getDocument(id);
        if (!cancelled) {
          setDoc(document);
          setLoadState('ready');
        }
      } catch (error: unknown) {
        if (cancelled) {
          return;
        }

        if (error instanceof ApiError && error.status === 404) {
          setLoadState('not-found');
        } else {
          setLoadError(getErrorMessage(error));
          setLoadState('error');
        }
      }
    };

    void load();

    return () => {
      cancelled = true;
      setApiAccessToken(null);
      pendingAnchorRef.current?.resolve(null);
      pendingAnchorRef.current = null;
    };
  }, [id]);

  const handleEditorError = useCallback((error: Error) => {
    setEditorError(error.message);
  }, []);

  function beginTitleEdit() {
    if (!doc) {
      return;
    }
    titleCancelRef.current = false;
    setTitleDraft(doc.title);
    setEditingTitle(true);
  }

  function cancelTitleEdit() {
    titleCancelRef.current = true;
    setEditingTitle(false);
  }

  async function commitTitleEdit() {
    if (!editingTitle) {
      return;
    }

    setEditingTitle(false);
    if (titleCancelRef.current) {
      titleCancelRef.current = false;
      return;
    }
    if (!doc) {
      return;
    }

    const title = titleDraft.trim();
    if (!title || title === doc.title) {
      return;
    }

    setSavingTitle(true);
    setActionError(null);
    try {
      const updated = await renameDocument(doc.id, title);
      setDoc(updated);
    } catch (error) {
      setActionError(getErrorMessage(error));
    } finally {
      setSavingTitle(false);
    }
  }

  function beginNameEdit() {
    setNameDraft(user.name);
    setEditingName(true);
  }

  function cancelNameEdit() {
    setEditingName(false);
  }

  function commitNameEdit() {
    if (!editingName) {
      return;
    }
    setName(nameDraft);
    setEditingName(false);
  }

  function handleHistoryRestored() {
    setHistoryOpen(false);
    if (!doc) {
      return;
    }
    getDocument(doc.id)
      .then(setDoc)
      .catch((error: unknown) => {
        setActionError(
          `Restored the version, but could not refresh metadata. ${getErrorMessage(
            error,
          )}`,
        );
      });
  }

  async function handleExport() {
    if (!doc || exporting) {
      return;
    }

    setExporting(true);
    setActionError(null);
    setNotice(null);
    try {
      const markdown = await getDocumentMarkdown(doc.id);
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = window.document.createElement('a');
      anchor.href = url;
      anchor.download = markdownFilename(doc.title);
      anchor.style.display = 'none';
      window.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setNotice('Markdown exported.');
    } catch (error) {
      setActionError(`Export failed. ${getErrorMessage(error)}`);
    } finally {
      setExporting(false);
    }
  }

  async function handleImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Reset immediately so choosing the same file again still fires onChange.
    event.target.value = '';
    if (!file || !doc) {
      return;
    }

    try {
      const markdown = await file.text();
      const confirmed = window.confirm(
        `Replace the contents of “${doc.title || 'Untitled document'}” with “${
          file.name
        }”? The current contents will be overwritten.`,
      );
      if (!confirmed) {
        return;
      }

      setImporting(true);
      setActionError(null);
      setNotice(null);
      await updateDocumentMarkdown(doc.id, markdown);

      try {
        const refreshed = await getDocument(doc.id);
        setDoc(refreshed);
      } catch (refreshError) {
        setActionError(
          `Imported the Markdown, but could not refresh document metadata. ${getErrorMessage(
            refreshError,
          )}`,
        );
      }

      setNotice(`Imported “${file.name}”. The live editor will sync the new content.`);
    } catch (error) {
      setActionError(`Import failed. ${getErrorMessage(error)}`);
    } finally {
      setImporting(false);
    }
  }

  function selectFlowdocProfile(profile: FlowdocProfile) {
    setFlowdocProfile(profile);
    // History rides only with the archive profile; content cannot carry it.
    if (profile === 'content') {
      setFlowdocIncludeHistory(false);
    }
  }

  function closeFlowdocPanel() {
    setFlowdocPanelOpen(false);
    flowdocToggleRef.current?.focus();
  }

  function handleFlowdocPanelKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && !flowdocExporting) {
      event.preventDefault();
      closeFlowdocPanel();
    }
  }

  async function handleFlowdocExport() {
    if (!doc || flowdocExporting) {
      return;
    }

    setFlowdocExporting(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await exportFlowdoc(doc.id, {
        profile: flowdocProfile,
        includeHistory:
          flowdocProfile === 'archive' ? flowdocIncludeHistory : false,
      });
      const url = URL.createObjectURL(result.blob);
      const anchor = window.document.createElement('a');
      anchor.href = url;
      anchor.download = result.filename;
      anchor.style.display = 'none';
      window.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setNotice(`FlowDoc exported as “${result.filename}”.`);
    } catch (error) {
      setActionError(describeFlowdocExportError(error, flowdocProfile));
    } finally {
      setFlowdocExporting(false);
    }
  }

  const header = (
    <header className="site-header">
      <Link to="/" className="back-link">
        <span aria-hidden="true">←</span> All documents
      </Link>

      <div className="header-actions">
        <div className={`user-chip${editingName ? ' is-editing' : ''}`}>
          <span
            className="user-dot"
            style={{ backgroundColor: user.color }}
            aria-hidden="true"
          />
          {editingName ? (
            <input
              className="user-name-input"
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              onBlur={commitNameEdit}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  event.currentTarget.blur();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  cancelNameEdit();
                }
              }}
              maxLength={40}
              autoFocus
              aria-label="Display name"
            />
          ) : (
            <button
              type="button"
              className="user-name-button"
              onClick={beginNameEdit}
              title="Change your display name"
            >
              {user.name}
            </button>
          )}
        </div>

        <button
          type="button"
          className={`button button-small${sideBySide ? ' button-primary' : ''}`}
          onClick={() => setSideBySide((active) => !active)}
          aria-pressed={sideBySide}
          disabled={loadState !== 'ready'}
        >
          Side by side
        </button>
        <button
          type="button"
          className="button button-small"
          onClick={() => setHistoryOpen(true)}
          disabled={loadState !== 'ready'}
        >
          History
        </button>
        <button
          type="button"
          className="button button-small"
          onClick={() => fileInputRef.current?.click()}
          disabled={
            loadState !== 'ready' || importing || !importAvailability.allowed
          }
          title={importAvailability.reason ?? undefined}
          aria-label={
            importAvailability.reason === null
              ? 'Import Markdown'
              : `Import Markdown unavailable: ${importAvailability.reason}`
          }
        >
          {importing ? 'Importing…' : 'Import Markdown'}
        </button>
        <button
          type="button"
          className="button button-small"
          onClick={() => void handleExport()}
          disabled={loadState !== 'ready' || exporting}
        >
          {exporting ? 'Exporting…' : 'Export Markdown'}
        </button>
        <button
          type="button"
          className="button button-small"
          ref={flowdocToggleRef}
          onClick={() => setFlowdocPanelOpen((open) => !open)}
          disabled={loadState !== 'ready' || flowdocExporting}
          aria-expanded={flowdocPanelOpen}
          aria-controls="flowdoc-export-panel"
        >
          Export .flowdoc
        </button>
        <input
          ref={fileInputRef}
          aria-label="Import Markdown file"
          type="file"
          accept=".md,.markdown,text/markdown"
          hidden
          onChange={(event) => void handleImportFile(event)}
        />
      </div>

      {flowdocPanelOpen && loadState === 'ready' ? (
        <div
          id="flowdoc-export-panel"
          className="flowdoc-panel"
          role="group"
          aria-label="Export FlowDoc"
          onKeyDown={handleFlowdocPanelKeyDown}
        >
          <fieldset className="flowdoc-fieldset">
            <legend>Profile</legend>
            <label className="flowdoc-choice">
              <input
                type="radio"
                name="flowdoc-export-profile"
                value="content"
                checked={flowdocProfile === 'content'}
                onChange={() => selectFlowdocProfile('content')}
                autoFocus
              />
              <span className="flowdoc-choice-copy">
                <strong>Content</strong>
                <span>Document and referenced images; no comments or history.</span>
              </span>
            </label>
            <label className="flowdoc-choice">
              <input
                type="radio"
                name="flowdoc-export-profile"
                value="archive"
                checked={flowdocProfile === 'archive'}
                onChange={() => selectFlowdocProfile('archive')}
              />
              <span className="flowdoc-choice-copy">
                <strong>Archive</strong>
                <span>Document, all images, and comments. Owner-only export.</span>
              </span>
            </label>
          </fieldset>
          <label
            className={`flowdoc-choice${
              flowdocProfile === 'content' ? ' is-disabled' : ''
            }`}
          >
            <input
              type="checkbox"
              checked={flowdocIncludeHistory}
              disabled={flowdocProfile === 'content'}
              onChange={(event) =>
                setFlowdocIncludeHistory(event.target.checked)
              }
            />
            <span className="flowdoc-choice-copy">
              <strong>Include history</strong>
              <span>Version history, archived with the document. Archive profile only.</span>
            </span>
          </label>
          <div className="flowdoc-panel-actions">
            <button
              type="button"
              className="button button-small button-primary"
              onClick={() => void handleFlowdocExport()}
              disabled={flowdocExporting}
            >
              {flowdocExporting ? 'Exporting…' : 'Download'}
            </button>
            <button
              type="button"
              className="button button-small button-quiet"
              onClick={closeFlowdocPanel}
              disabled={flowdocExporting}
            >
              Close
            </button>
          </div>
        </div>
      ) : null}
    </header>
  );

  if (loadState === 'loading') {
    return (
      <div className="app-shell">
        {header}
        <main className="page editor-page" aria-busy="true">
          <div className="document-heading">
            <div className="skeleton-line skeleton-heading" />
            <div className="skeleton-line skeleton-meta" />
          </div>
          <div className="editor-card editor-card-loading">
            <div className="skeleton-line" />
            <div className="skeleton-line" />
            <div className="skeleton-line skeleton-short" />
          </div>
        </main>
      </div>
    );
  }

  if (loadState === 'not-found') {
    return (
      <div className="app-shell">
        {header}
        <main className="page editor-page">
          <div className="empty-state not-found">
            <div className="empty-icon" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <h1>Document not found</h1>
            <p className="muted">
              This document may have been deleted, or the link may be incorrect.
            </p>
            <Link to="/" className="button button-primary">
              Back to documents
            </Link>
          </div>
        </main>
      </div>
    );
  }

  if (loadState === 'error' || !doc) {
    return (
      <div className="app-shell">
        {header}
        <main className="page editor-page">
          <div className="empty-state not-found">
            <h1>Could not open this document</h1>
            <p className="muted">{loadError ?? 'The document could not be loaded.'}</p>
            <div className="inline-actions">
              <button
                type="button"
                className="button button-primary"
                onClick={() => window.location.reload()}
              >
                Try again
              </button>
              <Link to="/" className="button">
                Back to documents
              </Link>
            </div>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="app-shell">
      {header}

      <main
        className={`page editor-page${sideBySide ? ' editor-page-side-by-side' : ''}`}
      >
        <div className="document-workspace">
          <div className="document-main">
            <div className="document-heading">
              <div className="title-line">
                {editingTitle ? (
                  <input
                    className="title-input"
                    value={titleDraft}
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onBlur={() => void commitTitleEdit()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        event.currentTarget.blur();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        cancelTitleEdit();
                      }
                    }}
                    maxLength={200}
                    autoFocus
                    aria-label="Document title"
                  />
                ) : (
                  <button
                    type="button"
                    className="title-button"
                    onClick={beginTitleEdit}
                    title="Click to rename"
                  >
                    {doc.title || 'Untitled document'}
                  </button>
                )}
                {savingTitle ? <span className="muted small-text">Saving…</span> : null}
                <span
                  className={`connection-badge connection-${status}`}
                  aria-live="polite"
                  title={`Collaboration server: ${collabUrl}`}
                >
                  <span className="connection-dot" aria-hidden="true" />
                  {STATUS_LABEL[status]}
                </span>
              </div>

              <p className="document-address muted" title="Bucket and key">
                {doc.address}
              </p>
              <p className="document-times muted">
                Updated {formatRelativeTime(doc.updatedAt)} · Created{' '}
                {formatDateTime(doc.createdAt)}
              </p>
            </div>

            {editorError ? (
              <div className="banner banner-error" role="alert">
                <span>Editor connection error: {editorError}</span>
                <button
                  type="button"
                  className="banner-dismiss"
                  onClick={() => setEditorError(null)}
                  aria-label="Dismiss editor error"
                >
                  ×
                </button>
              </div>
            ) : null}

            {actionError ? (
              <div className="banner banner-error" role="alert">
                <span>{actionError}</span>
                <button
                  type="button"
                  className="banner-dismiss"
                  onClick={() => setActionError(null)}
                  aria-label="Dismiss error"
                >
                  ×
                </button>
              </div>
            ) : null}

            {notice ? (
              <div className="banner banner-info" role="status">
                <span>{notice}</span>
                <button
                  type="button"
                  className="banner-dismiss"
                  onClick={() => setNotice(null)}
                  aria-label="Dismiss message"
                >
                  ×
                </button>
              </div>
            ) : null}

            {sideBySide ? (
              <section
                className="editor-card editor-card-side-by-side"
                aria-label="Side-by-side translation"
              >
                <div className="side-by-side-controls">
                  <button
                    type="button"
                    className="button button-small"
                    onClick={() => setSideBySide(false)}
                  >
                    Exit side-by-side
                  </button>
                </div>
                <SideBySideTranslation
                  key={doc.id}
                  documentId={doc.id}
                  collabUrl={collabUrl}
                  accessToken={accessToken ?? undefined}
                  refreshAccessToken={refreshAccessToken}
                  assets={assets}
                  anchors={anchors}
                  blocks={blockPolicies}
                  commands={demoCommands}
                  comments={comments}
                  debug={DEMO_DEBUG}
                  mentions={demoMentions}
                  sections={sectionPolicies}
                  user={user}
                  placeholder="Start writing…"
                  className="collab-editor"
                  onStatusChange={setStatus}
                  onError={handleEditorError}
                  translation={translation}
                />
              </section>
            ) : (
              <section className="editor-card" aria-label="Document editor">
                <CollaborativeEditor
                  key={doc.id}
                  documentId={doc.id}
                  collabUrl={collabUrl}
                  accessToken={accessToken ?? undefined}
                  refreshAccessToken={refreshAccessToken}
                  assets={assets}
                  anchors={anchors}
                  blocks={blockPolicies}
                  commands={demoCommands}
                  comments={comments}
                  debug={DEMO_DEBUG}
                  mentions={demoMentions}
                  sections={sectionPolicies}
                  user={user}
                  placeholder="Start writing…"
                  className="collab-editor"
                  onStatusChange={setStatus}
                  onError={handleEditorError}
                />
              </section>
            )}
          </div>
          <RequirementsPanel
            key={doc.id}
            documentId={doc.id}
            projection={requirements.projection}
            loading={requirements.loading}
            error={requirements.error}
            onRefresh={requirements.refresh}
          />
        </div>
      </main>

      {historyOpen ? (
        <HistoryDrawer
          documentId={doc.id}
          onClose={() => setHistoryOpen(false)}
          onRestored={handleHistoryRestored}
        />
      ) : null}

      {pendingAnchor !== null ? (
        <AnchorPicker
          key={doc.id}
          defaultDisplay={pendingAnchor.defaultDisplay}
          onCancel={() => settleAnchorPicker(null)}
          onSelect={settleAnchorPicker}
        />
      ) : null}
    </div>
  );
}
