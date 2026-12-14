import type {AnyLexicalExtension} from 'lexical';
import type {CommentsConfig} from './comments/types';
import type {AssetsConfig} from './assets/types';
import type {PdfProviderValue} from 'flowdoc-pdf/provider';
import type {CommandsConfig} from './commands/types';
import type {MentionsConfig} from './mentions/types';
import type {HostAnchorConfig} from './anchors/types';
import type {CollaborationSocket} from './collaborationSocket';
import type {
  BlockPolicyMap,
  SectionPolicyMap,
} from './sections/policy';

/**
 * A person editing the document. `color` is used for their presence chip and
 * their remote cursor.
 */
export type CollaborativeUser = {
  /** Stable actor id for history attribution. Defaults to `name`. */
  id?: string;
  name: string;
  color: string;
};

/**
 * The state of the document's collaboration connection.
 *
 * `connected` means the socket is open, the provider authenticated, and the
 * first sync completed — not merely that the shared websocket is open.
 * `unauthorized` means the server rejected the token (expired or revoked)
 * while the socket may still be open and retrying.
 */
export type EditorStatus =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'unauthorized';

export type CollaborativeEditorProps = {
  /** The Hocuspocus document name (the room to join). */
  documentId: string;
  /** WebSocket URL of the Hocuspocus server, e.g. `ws://localhost:1234`. */
  collabUrl: string;
  /** The local user's display name and colour. */
  user: CollaborativeUser;
  /**
   * Signed document access token (JWT). The host backend mints it for this
   * document and role, and it is sent to Hocuspocus as the provider token.
   * When omitted, a server running in dev mode falls back to its dev actor.
   */
  accessToken?: string;
  /**
   * Called when the server rejects the collaboration token (expired or
   * revoked). Return a freshly minted token; the provider re-authenticates
   * over the existing connection, so unsynced local edits survive and the
   * document is not resynced. The host should also update `accessToken` and
   * any REST bearer token it uses.
   */
  refreshAccessToken?: () => Promise<string | null | undefined>;
  /** Local monotonic authorization epoch; no editor remount is performed. */
  authorizationGeneration?: number;
  /** Placeholder shown while the document is empty. */
  placeholder?: string;
  /** Extra class name(s) applied to the package's outer element. */
  className?: string;
  /** Called whenever the connection status changes. */
  onStatusChange?: (status: EditorStatus) => void;
  /** Called for connection and provider errors. */
  onError?: (error: Error) => void;
  /**
   * Called 800ms after the last content change. Selection-only updates are
   * ignored. Use this to refresh derived data such as a translation.
   */
  onDocumentChange?: () => void;
  /**
   * Optional comments backend. When set, the editor shows comment marks, an
   * “Add comment” action, and a thread panel. Omit it to hide all comment UI.
   */
  comments?: CommentsConfig;
  /**
   * Optional encrypted asset backend. When set, the editor shows an “Insert
   * image” toolbar action and renders image nodes by fetching their bytes
   * through this adapter. Omit it to hide uploads while still rendering
   * existing image nodes as unavailable placeholders.
   */
  assets?: AssetsConfig;
  /**
   * Optional PDF engine wiring for PDF blocks (`PdfProviderValue`). When
   * set, the editor renders its PDF blocks as openable covers — the cover
   * uses the host's `assets.pdf.loadThumbnail` hook or, without one, page 1
   * rendered once through the injected renderer — and clicking a block
   * opens the modal `PdfViewer` with these values. Omit it to keep PDF
   * blocks as inert covers: no renderer is then ever constructed and no
   * engine downloaded, exactly like today. Covers render lazily, only when
   * a block nears the viewport, and their cache is scoped to this value's
   * renderer and byte loader: re-creating the value object is harmless, but
   * a new `renderer` or `loadBytes` identity retires the cached covers.
   */
  pdf?: PdfProviderValue;
  /**
   * Optional host anchor integration. When set, the editor shows “Insert
   * anchor” and “Insert anchor block” actions and renders host components for
   * anchor nodes. Omit it to keep existing anchors readable as labels.
   */
  anchors?: HostAnchorConfig;
  /**
   * Host-level read-only flag. It hides anchor and image insertion actions and
   * is passed to host anchor renderers through `readOnly`. The host remains
   * responsible for the actual role; the server is the enforcement point.
   * Defaults to `false`.
   */
  readOnly?: boolean;
  /**
   * Show Notion-style block controls in the left gutter: insert below, drag to
   * reorder, and open-comment counts. Defaults to `true`.
   */
  showBlockGutter?: boolean;
  /**
   * Optional host people directory for `@` mentions. Without it, typing `@`
   * stays plain text; stored mentions still render their label.
   */
  mentions?: MentionsConfig;
  /**
   * Extra `/` commands supplied by the host. Built-in block commands stay
   * available unless `includeBuiltins` is false.
   */
  commands?: CommandsConfig;
  /**
   * Show the developer debug panel. Off by default; the sandbox enables it
   * with `?debug=1`. Never contains access tokens or decrypted assets.
   */
  debug?: boolean;
  /**
   * Section policy from the requirements projection. When present, the editor
   * refuses edits that touch a section without `write`, renders section chrome
   * (progress, lock/read-only summaries), and makes the gutter section-aware.
   * Omit for flat schema-1 documents, where the base `readOnly` flag applies.
   */
  sections?: SectionPolicyMap;
  /**
   * Optional shared websocket from `useCollaborationSocket`. When provided,
   * this editor's provider attaches to that socket instead of opening its own
   * connection, letting a page with several editors share one websocket. The
   * socket must not be destroyed by the editor.
   */
  collaborationSocket?: CollaborationSocket;
  /**
   * Live block lock and instruction state from the requirements projection.
   * Applies to sectioned documents and flat section-content documents; the
   * plugin refuses mutation in any locked block and shows block instructions in
   * the gutter.
   */
  blocks?: BlockPolicyMap;
  /**
   * Host-supplied Lexical extensions registered alongside the editor's base
   * bundle, so a host can add custom nodes or editor behaviour without
   * forking the package. The base `collaborativeEditorExtension` (exported
   * from the package entry) is always included; hosts never rebuild the
   * editor's built-ins. Keep the array stable (module scope or `useMemo`):
   * a new array identity recreates the Lexical editor and its state is lost.
   */
  extensions?: readonly AnyLexicalExtension[];
};
