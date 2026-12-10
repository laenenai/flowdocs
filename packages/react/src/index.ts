import './editor.css';
import 'flowdoc-pdf/styles.css';

export type {
  CollaborativeEditorProps,
  CollaborativeUser,
  EditorStatus,
} from './types';
export {CollaborativeEditor} from './CollaborativeEditor';
export {useCollaborationSocket} from './collaborationSocket';
export type {CollaborationSocket} from './collaborationSocket';
export {collaborativeEditorExtension, editorTheme} from './extensions';
export {AssetsProvider, useAssets} from './assets/AssetsContext';
export type {AssetsProviderProps} from './assets/AssetsContext';
export {
  $createImageNode,
  $isImageNode,
  AssetImage,
  IMAGE_THUMB_MAX_WIDTH,
  ImageNode,
} from './assets/ImageNode';
export type {ImageNodePayload, SerializedImageNode} from './assets/ImageNode';
export {
  $createSectionNode,
  $isIdentifiedBlock,
  $isSectionNode,
  SECTION_NODE_TYPE,
  SECTION_NODE_VERSION,
  SectionNode,
  SectionNodeExtension,
} from './sections/SectionNode';
export type {
  SectionNodePayload,
  SerializedSectionNode,
} from './sections/SectionNode';
export {$walkDocumentBlocks} from './sections/walk';
export type {DocumentBlock} from './sections/walk';
export {BlockStatusChip} from './sections/BlockStatusChip';
export type {
  BlockStatusChipProps,
  BlockStatusNote,
} from './sections/BlockStatusChip';
export {
  $createMentionNode,
  $isMentionNode,
  MAX_MENTION_ID_LENGTH,
  MAX_MENTION_LABEL_LENGTH,
  MENTION_NODE_VERSION,
  MENTION_TYPE,
  MentionNode,
  normalizeMentionPayload,
} from './mentions/MentionNode';
export type {SerializedMentionNode} from './mentions/MentionNode';
export type {
  MentionCandidate,
  MentionPayload,
  MentionsConfig,
} from './mentions/types';
export type {
  CommandContext,
  CommandsConfig,
  HostCommand,
} from './commands/types';
export {InfoPopover} from './sections/InfoPopover';
export type {InfoPopoverProps} from './sections/InfoPopover';
export {
  $canMutateSelection,
  GUARDED_CONTENT_COMMANDS,
  boundaryCommandFor,
  canEditSection,
  canMutateRange,
  isBlockLocked,
  neighbourDirection,
  sectionForNode,
} from './sections/policy';
export type {
  BlockPolicy,
  BlockPolicyMap,
  BoundaryCommand,
  BoundaryDirection,
  MutationRange,
  SectionCapabilities,
  SectionPolicy,
  SectionPolicyMap,
} from './sections/policy';
export {SectionPolicyPlugin} from './sections/SectionPolicyPlugin';
export type {SectionPolicyPluginProps} from './sections/SectionPolicyPlugin';
export {
  applyTextEdits,
  FIND_MAX_MATCHES,
  FIND_MAX_SCAN_BYTES,
  findMatches,
  FindLimitError,
  lockedBlockIds,
  planReplaceAll,
  resolveCurrentIndex,
} from './find/findMatches';
export type {
  FindLimitErrorCode,
  FindMatch,
  FindMatchesResult,
  FindOptions,
  FindSkipReason,
  FindTextSegment,
  ReplacePlan,
  TextEdit,
  TextEditResult,
} from './find/findMatches';
export {
  FIND_CURRENT_HIGHLIGHT,
  FIND_MATCH_HIGHLIGHT,
  FindReplacePlugin,
  applyFindHighlights,
  clearFindHighlights,
} from './find/FindReplacePlugin';
export type {FindReplacePluginProps} from './find/FindReplacePlugin';
export {OutlinePanel, OUTLINE_PANEL_ID} from './sections/OutlinePanel';
export type {OutlinePanelProps} from './sections/OutlinePanel';
export {
  SectionViewProvider,
  useSectionView,
} from './sections/SectionViewContext';
export type {
  SectionViewContextValue,
  SectionViewProviderProps,
} from './sections/SectionViewContext';
export {
  $buildOutlineEntries,
  $countSectionBlocks,
  $moveSelectionOutOfFoldedSection,
  $selectSectionStart,
} from './sections/sectionView';
export type {OutlineEntry} from './sections/sectionView';
export {ImageLightbox} from './assets/ImageLightbox';
export type {
  ImageLightboxAsset,
  ImageLightboxProps,
} from './assets/ImageLightbox';
export {
  imageThreadsForAsset,
  ImageAnnotationsProvider,
  resolveCanAnnotate,
  useImageAnnotations,
} from './assets/ImageAnnotationsContext';
export type {
  ImageAnnotationsProviderProps,
  ImageAnnotationsValue,
} from './assets/ImageAnnotationsContext';
export {
  DEFAULT_MAX_IMAGE_BYTES,
  IMAGE_ACCEPT,
  INSERT_IMAGE_COMMAND,
  ImageUploadPlugin,
  isSupportedImageType,
  validateImageFile,
} from './assets/ImageUploadPlugin';
export type {ImageUploadPluginProps} from './assets/ImageUploadPlugin';
export type {
  AssetsConfig,
  AssetSummary,
  AssetVariantName,
  AssetVariantSummary,
} from './assets/types';
export {
  $createHostAnchorNode,
  $isHostAnchorNode,
  HOST_ANCHOR_NODE_VERSION,
  HOST_ANCHOR_TYPE,
  HostAnchorNode,
} from './anchors/HostAnchorNode';
export type {SerializedHostAnchorNode} from './anchors/HostAnchorNode';
export {
  HostAnchorProvider,
  useHostAnchorConfig,
} from './anchors/HostAnchorContext';
export type {HostAnchorProviderProps} from './anchors/HostAnchorContext';
export {
  INSERT_ANCHOR_COMMAND,
  HostAnchorPlugin,
} from './anchors/HostAnchorPlugin';
export type {HostAnchorPluginProps} from './anchors/HostAnchorPlugin';
export {
  DEFAULT_HOST_ANCHOR_MAX_LABEL_LENGTH,
  DEFAULT_HOST_ANCHOR_MAX_REF_LENGTH,
  validateHostAnchorPayload,
} from './anchors/types';
export type {
  HostAnchorConfig,
  HostAnchorPayload,
  HostAnchorRenderProps,
  HostAnchorValidationConfig,
  HostAnchorValidationResult,
} from './anchors/types';
export {createHttpCommentsAdapter, CommentsApiError} from './comments/httpAdapter';
export type {HttpCommentsAdapterOptions} from './comments/httpAdapter';
export {useComments} from './comments/useComments';
export type {UseCommentsResult} from './comments/useComments';
export {isImageThread} from './comments/types';
export type {
  CommentAnchor,
  CommentAuthor,
  CommentReply,
  CommentThread,
  CommentsAdapter,
  CommentsConfig,
  CreateCommentInput,
  CreateReplyInput,
  ImageCommentAnchor,
  ImageCommentThread,
} from './comments/types';
export {createHttpTranslationAdapter, TranslationApiError} from './translation/httpAdapter';
export type {HttpTranslationAdapterOptions} from './translation/httpAdapter';
export {useTranslation} from './translation/useTranslation';
export type {UseTranslationResult} from './translation/useTranslation';
export {
  isRtlLanguage,
  markdownToHtml,
  segmentsToHtml,
} from './translation/markdownHtml';
export type {RenderedSegment} from './translation/markdownHtml';
export {TranslationPane} from './translation/TranslationPane';
export type {TranslationPaneProps} from './translation/TranslationPane';
export {SideBySideTranslation} from './translation/SideBySideTranslation';
export type {SideBySideTranslationProps} from './translation/SideBySideTranslation';
export type {
  TranslateOptions,
  TranslationAdapter,
  TranslationConfig,
  TranslationLanguage,
  TranslationSegment,
  TranslationSnapshot,
} from './translation/types';
export {PdfViewer} from 'flowdoc-pdf/core';
export {PdfViewerError} from 'flowdoc-pdf/core';
export type {
  PdfAssetMetadata,
  PdfCommentAnchor,
  PdfCommentAuthor,
  PdfCommentReply,
  PdfCommentThread,
  PdfCreateThreadInput,
  PdfPageInfo,
  PdfRect,
  PdfTextChar,
  PdfTextSelection,
  PdfViewerErrorCode,
  PdfViewerProps,
  PdfViewerSource,
} from 'flowdoc-pdf/core';
export type {
  PdfAnnotation,
  PdfAnnotationGeometry,
  PdfAnnotationKind,
  PdfAnnotationsAdapter,
} from 'flowdoc-pdf/core';
export {memoryPdfAnnotations, validatePdfAnnotation} from 'flowdoc-pdf/core';
export {
  createHttpPdfAnnotationsAdapter,
  PdfAnnotationsAdapterError,
} from './pdf/httpAnnotations';
export type {HttpPdfAnnotationsAdapterOptions} from './pdf/httpAnnotations';
export type {
  PdfDocumentHandle,
  PdfRenderer,
  PdfRendererFactory,
} from 'flowdoc-pdf/core';
export {PdfExtension} from './pdf/PdfExtension';
export {PdfProvider, usePdf} from 'flowdoc-pdf/core';
export type {PdfProviderProps, PdfProviderValue} from 'flowdoc-pdf/core';
export {
  $createPdfNode,
  $isPdfNode,
  PDF_NODE_TYPE,
  PDF_NODE_VERSION,
  PdfNode,
  PdfThumbnail,
} from './pdf/PdfNode';
export type {
  PdfNodePayload,
  PdfThumbnailProps,
  SerializedPdfNode,
} from './pdf/PdfNode';
export {createPdfiumRenderer, PDFIUM_MODULE_ID} from 'flowdoc-pdf/pdfium';
export {
  createWorkerPdfRenderer,
  PDF_WORKER_REQUEST_TIMEOUT_MS,
  PdfWorkerTimeoutError,
} from 'flowdoc-pdf/core';
export type {CreateWorkerPdfRendererOptions} from 'flowdoc-pdf/core';
export type {
  CreatePdfiumRendererOptions,
  PdfiumDocument,
  PdfiumModule,
  PdfiumPageInfo,
  PdfiumRect,
  PdfiumTextChar,
} from 'flowdoc-pdf/pdfium';
