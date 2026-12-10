import {$addMarkID, $removeMarkID} from '@lexical/mark';
import {ContentEditable} from '@lexical/react/LexicalContentEditable';
import {LexicalCollaboration} from '@lexical/react/LexicalCollaborationContext';
import {CollaborationPluginV2__EXPERIMENTAL} from '@lexical/react/LexicalCollaborationPlugin';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {MarkdownShortcutPlugin} from '@lexical/react/LexicalMarkdownShortcutPlugin';
import {LexicalExtensionComposer} from '@lexical/react/LexicalExtensionComposer';
import {$getSelection, $isRangeSelection} from 'lexical';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {BlockGutter} from './BlockGutter';
import {ConnectionBadge} from './ConnectionBadge';
import {DebugPanel} from './DebugPanel';
import {EditablePlugin} from './EditablePlugin';
import {FindReplacePlugin} from './find/FindReplacePlugin';
import {FloatingToolbar} from './FloatingToolbar';
import {AssetsProvider} from './assets/AssetsContext';
import {PdfProvider} from 'flowdoc-pdf/provider';
import {
  EMPTY_IMAGE_ANNOTATIONS,
  ImageAnnotationsProvider,
  resolveCanAnnotate,
  type ImageAnnotationsValue,
} from './assets/ImageAnnotationsContext';
import {ImageUploadPlugin} from './assets/ImageUploadPlugin';
import {HostAnchorProvider} from './anchors/HostAnchorContext';
import {HostAnchorPlugin} from './anchors/HostAnchorPlugin';
import {composeEditorExtension} from './extensions';
import {PresenceBar} from './PresenceBar';
import {MentionPlugin} from './mentions/MentionPlugin';
import {MentionsProvider} from './mentions/MentionsContext';
import {SlashCommandPlugin} from './commands/SlashCommandPlugin';
import {FloatingLinkEditor} from './writing/LinkEditor';
import {MARKDOWN_TRANSFORMERS} from './writing/markdown';
import {
  OUTLINE_PANEL_ID,
  OutlinePanel,
} from './sections/OutlinePanel';
import {SectionPolicyPlugin} from './sections/SectionPolicyPlugin';
import {SectionViewProvider} from './sections/SectionViewContext';
import {TableActionBar} from './TableActionBar';
import {TableHoverInsert} from './table/TableHoverInsert';
import {TableResizer} from './table/TableResizer';
import {Toolbar} from './Toolbar';
import {CommentsPanel} from './comments/CommentsPanel';
import {
  useFocusCommentThread,
  useHighlightCommentThread,
  useSyncCommentMarks,
} from './comments/CommentMarks';
import {
  InlineCommentComposer,
  type InlineCommentAnchor,
} from './comments/InlineCommentComposer';
import {useComments} from './comments/useComments';
import {isImageThread} from './comments/types';
import type {CollaborativeEditorProps, CollaborativeUser} from './types';
import {
  usePresence,
  useProviderStatus,
} from './useCollaborationState';
import {
  useCollaborationSession,
  type CollaborationSession,
} from './useCollaborationSession';

function joinClassNames(...values: Array<string | undefined | null>): string {
  return values.filter(Boolean).join(' ');
}

/**
 * Chooses the Hocuspocus provider token. A signed access token always wins.
 * Without one, the legacy dev actor JSON is used for local/development
 * consumers that do not mint a token. Servers in JWT mode still reject that
 * fallback, so production hosts must supply `accessToken`.
 */
export function resolveProviderToken(
  accessToken: string | undefined,
  user: CollaborativeUser,
): string | undefined {
  if (typeof accessToken === 'string' && accessToken.trim() !== '') {
    return accessToken;
  }
  return JSON.stringify({
    id: user.id ?? user.name,
    name: user.name,
    color: user.color,
  });
}

/** Content changes settle for this long before `onDocumentChange` fires. */
const DOCUMENT_CHANGE_DEBOUNCE_MS = 800;

type EditorWorkspaceProps = Pick<
  CollaborativeEditorProps,
  | 'accessToken'
  | 'authorizationGeneration'
  | 'anchors'
  | 'assets'
  | 'blocks'
  | 'collabUrl'
  | 'commands'
  | 'comments'
  | 'debug'
  | 'documentId'
  | 'mentions'
  | 'onDocumentChange'
  | 'onError'
  | 'onStatusChange'
  | 'placeholder'
  | 'readOnly'
  | 'sections'
  | 'showBlockGutter'
  | 'user'
> & {
  session: CollaborationSession;
  onImageAnnotationsChange: (value: ImageAnnotationsValue) => void;
};

function newCommentId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Converts a DOM range to a viewport rectangle for the inline composer.
 * Returns null when the range is collapsed, detached, outside the editor
 * root, or too small to anchor to, in which case the sidebar composer is the
 * fallback.
 */
function rangeToAnchor(
  range: Range | null,
  rootElement: HTMLElement | null,
): InlineCommentAnchor | null {
  if (range === null || rootElement === null || range.collapsed) {
    return null;
  }
  if (
    !rootElement.contains(range.startContainer) ||
    !rootElement.contains(range.endContainer) ||
    !range.startContainer.isConnected ||
    !range.endContainer.isConnected
  ) {
    return null;
  }
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return null;
  }
  return {
    top: rect.top,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  };
}

/**
 * Reads the current DOM selection's viewport rectangle for the inline
 * composer. Returns null when there is nothing usable to anchor to, in
 * which case the sidebar composer is the fallback.
 */
function captureSelectionAnchor(
  rootElement: HTMLElement | null,
): InlineCommentAnchor | null {
  const selection = window.getSelection();
  if (selection === null || selection.rangeCount === 0) {
    return null;
  }
  return rangeToAnchor(selection.getRangeAt(0), rootElement);
}

function EditorWorkspace({
  accessToken,
  authorizationGeneration = 0,
  anchors,
  assets,
  blocks,
  collabUrl,
  commands,
  comments,
  debug = false,
  documentId,
  mentions,
  onDocumentChange,
  onError,
  onImageAnnotationsChange,
  onStatusChange,
  placeholder = 'Start writing…',
  readOnly = false,
  sections,
  session,
  showBlockGutter = true,
  user,
}: EditorWorkspaceProps): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const status = useProviderStatus(session, onStatusChange, onError);
  const presence = usePresence(session, user);
  const cursorsContainerRef = useRef<HTMLDivElement | null>(null);
  const [cursorsContainerReady, setCursorsContainerReady] = useState(false);
  const commentState = useComments(
    comments?.adapter ?? null,
    documentId,
    comments?.pollIntervalMs ?? 0,
  );
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [pendingComment, setPendingComment] = useState<{
    anchor: InlineCommentAnchor | null;
    id: string;
    quote: string;
    /** Present when this pending comment is an image annotation. */
    image?: {assetId: string; x: number; y: number};
  } | null>(null);
  const [commentNotice, setCommentNotice] = useState<string | null>(null);
  const focusCommentThread = useFocusCommentThread();
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  // Image threads have no text marks, so they must never drive mark
  // highlighting. Only unresolved text threads qualify.
  const highlightedCommentId =
    activeCommentId !== null &&
    commentState.threads.some(
      (thread) =>
        thread.id === activeCommentId &&
        !thread.resolved &&
        !isImageThread(thread),
    )
      ? activeCommentId
      : null;
  const canAnnotate = resolveCanAnnotate(comments);
  const canComment = comments !== undefined && (comments.canComment ?? true);

  useSyncCommentMarks(commentState.threads, comments !== undefined);
  useHighlightCommentThread(highlightedCommentId);

  // Keep the latest callback without re-registering the listener (which would
  // restart the debounce) on every parent render.
  const onDocumentChangeRef = useRef(onDocumentChange);
  useEffect(() => {
    onDocumentChangeRef.current = onDocumentChange;
  }, [onDocumentChange]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unregister = editor.registerUpdateListener(
      ({dirtyElements, dirtyLeaves}) => {
        // Selection-only updates have no dirty nodes and must not schedule a
        // translation.
        if (dirtyElements.size === 0 && dirtyLeaves.size === 0) {
          return;
        }
        if (onDocumentChangeRef.current === undefined) {
          return;
        }
        if (timer !== null) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => {
          timer = null;
          onDocumentChangeRef.current?.();
        }, DOCUMENT_CHANGE_DEBOUNCE_MS);
      },
    );
    return () => {
      unregister();
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [editor]);

  const openCommentThread = useCallback(
    (threadId: string) => {
      setActiveCommentId(threadId);
      setCommentsOpen(true);
      // The panel mounts on the next commit; scroll after it is in the DOM.
      // Image threads have no mark, so this is a harmless no-op for them.
      requestAnimationFrame(() => focusCommentThread(threadId));
    },
    [focusCommentThread],
  );

  const beginComment = () => {
    if (!comments || !canComment) {
      return;
    }
    setCommentNotice(null);

    // Invoking Add comment while a composer is already open (both toolbars
    // stay active) must not leave the previous pending selection mark behind
    // as an orphan highlight with no thread.
    const previousPending = pendingComment;
    const id = newCommentId();
    let quote = '';
    editor.update(
      () => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || selection.isCollapsed()) {
          return;
        }
        quote = selection
          .getTextContent()
          .trim()
          .replace(/\s+/g, ' ')
          .slice(0, 500);
        if (!quote) {
          return;
        }
        $addMarkID(id, selection);
        if (previousPending !== null) {
          $removeMarkID(previousPending.id);
        }
      },
      {discrete: true},
    );

    if (!quote) {
      setCommentsOpen(true);
      setCommentNotice('Select some text first, then add a comment.');
      return;
    }

    const rootElement = editor.getRootElement();
    const anchor = captureSelectionAnchor(rootElement);
    // Keep the captured range so the card can be realigned after opening the
    // sidebar narrows the editor, even though focus moves to the textarea.
    const selection = window.getSelection();
    const savedRange =
      selection !== null && selection.rangeCount > 0
        ? selection.getRangeAt(0).cloneRange()
        : null;
    setPendingComment({anchor, id, quote});
    setCommentsOpen(true);
    if (savedRange !== null) {
      requestAnimationFrame(() => {
        const nextAnchor = rangeToAnchor(savedRange, editor.getRootElement());
        if (nextAnchor === null) {
          return;
        }
        setPendingComment((current) =>
          current !== null && current.id === id
            ? {...current, anchor: nextAnchor}
            : current,
        );
      });
    }
  };

  const cancelPendingComment = () => {
    // Image annotations never added a text mark, so there is nothing to undo
    // in the document for them.
    if (pendingComment && pendingComment.image === undefined) {
      editor.update(
        () => {
          $removeMarkID(pendingComment.id);
        },
        {discrete: true},
      );
    }
    setPendingComment(null);
    setCommentNotice(null);
  };

  const annotateImage = useCallback(
    (assetId: string, x: number, y: number) => {
      if (!comments || !canComment) {
        return;
      }
      setCommentNotice(null);
      const previousPending = pendingComment;
      const id = newCommentId();
      if (previousPending && previousPending.image === undefined) {
        editor.update(
          () => {
            $removeMarkID(previousPending.id);
          },
          {discrete: true},
        );
      }
      setPendingComment({
        anchor: null,
        id,
        image: {assetId, x, y},
        quote: 'Image annotation',
      });
      setCommentsOpen(true);
    },
    [canComment, comments, editor, pendingComment],
  );

  const imageAnnotations: ImageAnnotationsValue = useMemo(
    () => ({
      activeThreadId: activeCommentId,
      annotate: annotateImage,
      canAnnotate,
      openThread: openCommentThread,
      threads: commentState.threads,
    }),
    [
      activeCommentId,
      annotateImage,
      canAnnotate,
      commentState.threads,
      openCommentThread,
    ],
  );

  const submitPendingComment = async (body: string) => {
    if (!comments || !canComment || !pendingComment) {
      return;
    }
    const image = pendingComment.image;
    await commentState.createThread({
      author: comments.author,
      body,
      id: pendingComment.id,
      quote: pendingComment.quote,
      ...(image !== undefined
        ? {assetId: image.assetId, x: image.x, y: image.y}
        : {}),
    });
    setPendingComment(null);
    // The composer's submit button unmounts; return focus to the document so
    // the user can keep typing without clicking back into the editor.
    editor.focus();
  };

  const deleteCommentThread = async (threadId: string) => {
    if (!canComment) {
      return;
    }
    const thread = commentState.threads.find((item) => item.id === threadId);
    await commentState.removeThread(threadId);
    // Image pins never added a mark; only text threads have one to remove.
    if (thread === undefined || !isImageThread(thread)) {
      editor.update(
        () => {
          $removeMarkID(threadId);
        },
        {discrete: true},
      );
    }
  };

  const closeComments = () => {
    if (pendingComment) {
      cancelPendingComment();
    }
    setActiveCommentId(null);
    setCommentsOpen(false);
  };

  const unresolvedCount = commentState.threads.filter(
    (thread) => !thread.resolved,
  ).length;

  // CollaborationPluginV2 creates its cursor portal during render and reads
  // `cursorsContainerRef.current` at that moment. Mount it one commit later so
  // the overlay ref is attached; otherwise the portal falls back to <body>.
  useEffect(() => {
    setCursorsContainerReady(true);
  }, []);

  useEffect(() => {
    onImageAnnotationsChange(imageAnnotations);
  }, [imageAnnotations, onImageAnnotationsChange]);

  return (
    <SectionViewProvider readOnly={readOnly}>
      <div className="lce-editor">
        <div className="lce-topbar">
          <PresenceBar users={presence} />
          <div className="lce-topbar-actions">
            <button
              aria-expanded={findOpen}
              className={`lce-find-toggle${
                findOpen ? ' lce-find-toggle--active' : ''
              }`}
              onClick={() =>
                setFindOpen((open) => {
                  if (!open) {
                    setOutlineOpen(false);
                  }
                  return !open;
                })
              }
              type="button"
            >
              Find
            </button>
            {debug ? (
              <button
                aria-expanded={debugOpen}
                className="lce-debug-toggle"
                onClick={() => setDebugOpen((open) => !open)}
                type="button"
              >
                Debug
              </button>
            ) : null}
            {sections !== undefined ? (
              <button
                aria-controls={outlineOpen ? OUTLINE_PANEL_ID : undefined}
                aria-expanded={outlineOpen}
                className={`lce-outline-toggle${
                  outlineOpen ? ' lce-outline-toggle--active' : ''
                }`}
                onClick={() =>
                  setOutlineOpen((open) => {
                    if (!open) {
                      setFindOpen(false);
                    }
                    return !open;
                  })
                }
                type="button"
              >
                Outline
              </button>
            ) : null}
            {comments ? (
              <button
                className={`lce-comments-toggle${
                  commentsOpen ? ' lce-comments-toggle--active' : ''
                }`}
                onClick={() => {
                  if (commentsOpen) {
                    closeComments();
                  } else {
                    setCommentsOpen(true);
                  }
                }}
                type="button"
              >
                Comments
                {unresolvedCount > 0 ? (
                  <span className="lce-comments-count">{unresolvedCount}</span>
                ) : null}
              </button>
            ) : null}
            <ConnectionBadge status={status} url={collabUrl} />
          </div>
        </div>

        <Toolbar
          blocks={blocks}
          onAddComment={canComment ? beginComment : undefined}
          readOnly={readOnly}
          sections={sections}
        />

        <ImageUploadPlugin assets={assets} />
        <HostAnchorPlugin
          config={anchors}
          readOnly={readOnly}
          authorizationGeneration={authorizationGeneration}
          authorizationToken={accessToken}
        />
        {sections !== undefined || blocks !== undefined ? (
          <SectionPolicyPlugin blocks={blocks} sections={sections ?? {}} />
        ) : null}

        {pendingComment === null ? (
          <FloatingToolbar
            onAddComment={canComment ? beginComment : undefined}
          />
        ) : null}

        {canComment &&
        comments !== undefined &&
        pendingComment !== null &&
        pendingComment.anchor !== null ? (
          <InlineCommentComposer
            anchor={pendingComment.anchor}
            author={comments.author}
            onCancel={cancelPendingComment}
            onSubmit={submitPendingComment}
            quote={pendingComment.quote}
          />
        ) : null}

        {commentNotice ? (
          <div className="lce-comment-notice" role="status">
            {commentNotice}
            <button
              aria-label="Dismiss comment message"
              onClick={() => setCommentNotice(null)}
              type="button"
            >
              ×
            </button>
          </div>
        ) : null}

        <div className="lce-editor-body">
          <div className="lce-editor-main">
            <FindReplacePlugin
              blocks={blocks}
              onClose={() => setFindOpen(false)}
              onOpen={() => {
                setOutlineOpen(false);
                setFindOpen(true);
              }}
              open={findOpen}
              provider={session.provider}
              readOnly={readOnly}
              sections={sections}
            />

            <ContentEditable
              aria-placeholder={placeholder}
              className="lce-content"
              dir="auto"
              placeholder={<div className="lce-placeholder">{placeholder}</div>}
              role="textbox"
            />

            <TableActionBar />
            {readOnly ? null : (
              <>
                <TableHoverInsert />
                <TableResizer />
                <MarkdownShortcutPlugin transformers={MARKDOWN_TRANSFORMERS} />
                <FloatingLinkEditor />
              </>
            )}

            <SlashCommandPlugin
              anchorsAvailable={anchors !== undefined}
              assetsAvailable={assets !== undefined}
              blocks={blocks}
              commands={commands}
              readOnly={readOnly}
              sections={sections}
            />

            {mentions !== undefined ? (
              <MentionPlugin
                blocks={blocks}
                config={mentions}
                readOnly={readOnly}
                sections={sections}
              />
            ) : null}

            {showBlockGutter ? (
              <BlockGutter
                blocks={blocks}
                onHoverThread={setActiveCommentId}
                onOpenThread={comments ? openCommentThread : undefined}
                readOnly={readOnly}
                sections={sections}
                threads={commentState.threads}
              />
            ) : null}

            <div
              aria-hidden="true"
              className="lce-cursors"
              ref={cursorsContainerRef}
            />

            {cursorsContainerReady ? (
              <CollaborationPluginV2__EXPERIMENTAL
                cursorsContainerRef={cursorsContainerRef}
                cursorColor={user.color}
                doc={session.doc}
                id={documentId}
                provider={session.lexicalProvider}
                selectionHighlight
                username={user.name}
              />
            ) : null}

            {sections !== undefined && outlineOpen ? (
              <OutlinePanel
                onClose={() => setOutlineOpen(false)}
                readOnly={readOnly}
                sections={sections}
              />
            ) : null}
          </div>

          {comments && commentsOpen ? (
            <CommentsPanel
              author={comments.author}
              canComment={canComment}
              comments={commentState}
              draftOpen={pendingComment !== null && pendingComment.anchor !== null}
              onCancelPending={cancelPendingComment}
              onClose={closeComments}
              onDeleteThread={deleteCommentThread}
              onFocusThread={openCommentThread}
              onHoverThread={setActiveCommentId}
              onResolveThread={
                canComment
                  ? (threadId, resolved) =>
                      commentState
                        .setResolved(threadId, resolved)
                        .then(() => undefined)
                  : async () => undefined
              }
              onSubmitPending={submitPendingComment}
              pending={pendingComment?.anchor ? null : pendingComment}
            />
          ) : null}
        </div>
      {debug ? (
        <DebugPanel
          blocks={blocks}
          documentId={documentId}
          editor={editor}
          onClose={() => setDebugOpen(false)}
          open={debugOpen}
          readOnly={readOnly}
          sections={sections}
          session={session}
          status={status}
          threads={commentState.threads}
          user={user}
        />
      ) : null}
      </div>
    </SectionViewProvider>
  );
}

function CollaborativeEditorInstance(
  props: CollaborativeEditorProps,
): JSX.Element {
  const {
    accessToken,
    authorizationGeneration = 0,
    anchors,
    assets,
    blocks,
    collabUrl,
    collaborationSocket,
    commands,
    comments,
    debug,
    documentId,
    extensions,
    mentions,
    onDocumentChange,
    onError,
    onStatusChange,
    placeholder,
    pdf,
    readOnly = false,
    refreshAccessToken,
    sections,
    showBlockGutter,
    user,
  } = props;
  const [imageAnnotations, setImageAnnotations] = useState<ImageAnnotationsValue>(
    EMPTY_IMAGE_ANNOTATIONS,
  );
  // The composer rebuilds the editor when the root extension identity
  // changes, so compose once per `extensions` value; hosts that keep their
  // array stable keep the same editor across renders.
  const rootExtension = useMemo(
    () => composeEditorExtension(extensions),
    [extensions],
  );
  // A signed, document-scoped token always wins. The dev fallback keeps
  // existing local consumers working when they do not mint a token.
  const {error, session} = useCollaborationSession(
    documentId,
    collabUrl,
    resolveProviderToken(accessToken, user),
    onError,
    collaborationSocket,
    refreshAccessToken,
  );

  if (session === null) {
    return (
      <div
        className={joinClassNames(
          'lce-state',
          error ? 'lce-state--error' : 'lce-state--loading',
        )}
        role={error ? 'alert' : 'status'}
      >
        {error ? (
          <>
            <strong>Could not connect to the collaboration server.</strong>
            <span>{error.message}</span>
          </>
        ) : (
          <span>Connecting to collaboration server…</span>
        )}
      </div>
    );
  }

  return (
    <LexicalCollaboration>
      <ImageAnnotationsProvider value={imageAnnotations}>
        <AssetsProvider assets={assets}>
          <PdfProvider value={pdf}>
            <HostAnchorProvider
              config={anchors}
              readOnly={readOnly}
              authorizationGeneration={authorizationGeneration}
              authorizationToken={accessToken}
            >
            <MentionsProvider config={mentions}>
            <LexicalExtensionComposer
              contentEditable={null}
              extension={rootExtension}
            >
              <EditablePlugin readOnly={readOnly} />
              <EditorWorkspace
                accessToken={accessToken}
                authorizationGeneration={authorizationGeneration}
                anchors={anchors}
                assets={assets}
                blocks={blocks}
                collabUrl={collabUrl}
                commands={commands}
                comments={comments}
                debug={debug}
                documentId={documentId}
                mentions={mentions}
                onDocumentChange={onDocumentChange}
                onError={onError}
                onImageAnnotationsChange={setImageAnnotations}
                onStatusChange={onStatusChange}
                placeholder={placeholder}
                readOnly={readOnly}
                sections={sections}
                session={session}
                showBlockGutter={showBlockGutter}
                user={user}
              />
            </LexicalExtensionComposer>
            </MentionsProvider>
            </HostAnchorProvider>
          </PdfProvider>
        </AssetsProvider>
      </ImageAnnotationsProvider>
    </LexicalCollaboration>
  );
}

/**
 * A rich-text editor connected to a Hocuspocus room, with a formatting
 * toolbar, live presence, connection status, and remote cursors.
 */
export function CollaborativeEditor(
  props: CollaborativeEditorProps,
): JSX.Element {
  const {className, collabUrl, documentId} = props;

  return (
    <div className={joinClassNames('lce-root', className)}>
      <CollaborativeEditorInstance
        {...props}
        key={`${documentId}\u0000${collabUrl}`}
      />
    </div>
  );
}
