import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CollaborativeEditor,
  createHttpCommentsAdapter,
  type AssetsConfig,
  type CommandsConfig,
  type CommentsConfig,
  type MentionsConfig,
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
};

/**
 * One section's editor. The collaboration room and the minted token are the
 * section content document, never the tree container; the tree id is retained
 * for the host's agent/extension slot.
 */
export function SectionEditor({
  documentId,
  contentDocumentId,
  readOnly,
  canComment,
  mentions,
  commands,
}: SectionEditorProps) {
  const { user } = useAuth();
  const { token, error: tokenError, refresh } = useCollabToken(contentDocumentId);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);

  useEffect(() => {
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
  }, []);

  const handleEditorError = useCallback((error: Error) => {
    setConfigError(error.message);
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
  if (config === null || token === null) {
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
      <CollaborativeEditor
        key={contentDocumentId}
        documentId={contentDocumentId}
        collabUrl={config.collabUrl}
        accessToken={token}
        refreshAccessToken={refresh}
        user={{ name: user.name, color: user.color }}
        onError={handleEditorError}
        placeholder="Start writing this section…"
        className="app-collaborative-editor"
        readOnly={readOnly}
        assets={assets}
        comments={comments}
        mentions={mentions}
        commands={commands}
      />
    </section>
  );
}
