import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CollaborativeEditor,
  createHttpCommentsAdapter,
  type AssetsConfig,
  type BlockPolicyMap,
  type CollaborationSocket,
  type CommandsConfig,
  type CommentsConfig,
  type EditorStatus,
  type MentionsConfig,
  type SectionPolicyMap,
} from 'flowdoc';

import {
  fetchDocumentAsset,
  getAppConfig,
  uploadDocumentAsset,
  type AppConfig,
} from '../api/client';
import { useAuth } from '../auth/AuthProvider';
import { useCollabToken } from '../hooks/useCollabToken';

/** Client-side image cap; the server enforces the authoritative limit. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type SectionEditorProps = {
  /** The tree container id; kept for the host context/slot. */
  documentId: string;
  /** The section's content document, which owns the collaboration room. */
  contentDocumentId: string;
  /** Canonical edit capability: false renders a read-only editor. */
  readOnly: boolean;
  /** Canonical comment capability, independent of the edit capability. */
  canComment: boolean;
  /** Host mention candidates for the tree's member scope, when available. */
  mentions?: MentionsConfig;
  /** Host slash commands from the app database, when available. */
  commands?: CommandsConfig;
  /**
   * Set by a host that owns the page socket and token. When present the
   * editor joins through the shared socket and never opens its own.
   */
  collabUrl?: string;
  collaborationSocket?: CollaborationSocket;
  accessToken?: string;
  refreshAccessToken?: () => Promise<string | null | undefined>;
  blocks?: BlockPolicyMap;
  sections?: SectionPolicyMap;
};

/**
 * One section's editor. In self-contained mode it mints a token scoped to the
 * section content document (the collaboration room), never the tree container.
 * In shared mode the host supplies the page's tree-scoped token and socket. The
 * tree id is retained for the host's agent/extension slot.
 */
export function SectionEditor({
  documentId,
  contentDocumentId,
  readOnly,
  canComment,
  mentions,
  commands,
  collabUrl,
  collaborationSocket,
  accessToken,
  refreshAccessToken,
  blocks,
  sections,
}: SectionEditorProps) {
  const shared = collabUrl !== undefined;
  const { user } = useAuth();
  // In shared mode the page owns the tree token; an empty document id keeps
  // this hook inert so no private per-section request is ever made.
  const {
    token: mintedToken,
    error: tokenError,
    refresh: mintRefresh,
  } = useCollabToken(shared ? '' : contentDocumentId);
  const editorToken = shared ? accessToken : (mintedToken ?? undefined);
  const editorRefresh = shared ? refreshAccessToken : mintRefresh;
  const [config, setConfig] = useState<AppConfig | null>(
    shared ? { collabUrl, bucket: '' } : null,
  );
  // The boot config fetch is fatal: without it there is no editor to show.
  const [configError, setConfigError] = useState<string | null>(null);
  // Provider/editor errors are non-fatal: the editor stays mounted so the
  // shared socket can reconnect and unsynced local edits survive.
  const [editorError, setEditorError] = useState<string | null>(null);

  useEffect(() => {
    if (shared) return;
    let active = true;
    getAppConfig()
      .then((loaded) => {
        if (active) setConfig(loaded);
      })
      .catch((error: unknown) => {
        if (active) {
          setConfigError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      active = false;
    };
  }, [shared]);

  // A different section means a different room; a stale error banner from the
  // previous provider must not follow the editor across documents.
  useEffect(() => {
    setEditorError(null);
  }, [contentDocumentId]);

  const handleEditorError = useCallback((error: Error) => {
    setEditorError(error.message);
  }, []);

  const handleStatusChange = useCallback((status: EditorStatus) => {
    if (status === 'connected') setEditorError(null);
  }, []);

  const assets = useMemo<AssetsConfig>(
    () => ({
      maxBytes: MAX_IMAGE_BYTES,
      upload: (file) => uploadDocumentAsset(contentDocumentId, file),
      fetch: (assetId, variant, signal) =>
        fetchDocumentAsset(contentDocumentId, assetId, variant, signal),
    }),
    [contentDocumentId],
  );

  // Comments are scoped to this section's content document and go through the
  // same-origin BFF proxy, which attaches the bearer token. No token is put
  // in a URL or exposed to the editor.
  const comments = useMemo<CommentsConfig | undefined>(() => {
    if (user === null || user === undefined) return undefined;
    return {
      adapter: createHttpCommentsAdapter({ baseUrl: '' }),
      author: { id: user.id ?? user.name, name: user.name, color: user.color },
      canComment,
    };
  }, [canComment, user]);

  if (user === null || user === undefined) {
    return null;
  }

  // A shared host is still loading its single socket or tree token. Wait for
  // both instead of falling back to a private socket and per-section mint.
  if (shared && (collaborationSocket == null || editorToken === undefined)) {
    return (
      <div className="loading-panel" aria-busy="true">
        Preparing the section editor…
      </div>
    );
  }

  if (tokenError !== null) {
    return (
      <div className="banner banner-error" role="alert">
        Could not authenticate this section editor. {tokenError.message}
      </div>
    );
  }
  if (configError !== null) {
    return (
      <div className="banner banner-error" role="alert">
        Could not load the collaboration configuration. {configError}
      </div>
    );
  }
  if (config === null || editorToken === undefined) {
    return (
      <div className="loading-panel" aria-busy="true">
        Preparing the section editor…
      </div>
    );
  }

  return (
    <section
      className="section-editor"
      aria-label="Section editor"
      data-tree-document-id={documentId}
      data-content-document-id={contentDocumentId}
    >
      {editorError !== null ? (
        <div className="banner banner-error" role="status">
          Collaboration connection lost. Reconnecting… {editorError}
        </div>
      ) : null}
      <CollaborativeEditor
        key={contentDocumentId}
        documentId={contentDocumentId}
        collabUrl={config.collabUrl}
        collaborationSocket={collaborationSocket}
        accessToken={editorToken}
        refreshAccessToken={editorRefresh}
        user={{ name: user.name, color: user.color }}
        onError={handleEditorError}
        onStatusChange={handleStatusChange}
        placeholder="Start writing this section…"
        className="app-collaborative-editor"
        readOnly={readOnly}
        assets={assets}
        comments={comments}
        mentions={mentions}
        commands={commands}
        blocks={blocks}
        sections={sections}
      />
    </section>
  );
}
