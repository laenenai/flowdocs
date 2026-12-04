import './editor.css';

export type {
  CollaborativeEditorProps,
  CollaborativeUser,
  EditorStatus,
} from './types';
export {CollaborativeEditor} from './CollaborativeEditor';
export {AssetsProvider, useAssets} from './assets/AssetsContext';
export type {AssetsProviderProps} from './assets/AssetsContext';
export {
  $createImageNode,
  $isImageNode,
  AssetImage,
  ImageNode,
} from './assets/ImageNode';
export type {
  ImageNodePayload,
  SerializedImageNode,
} from './assets/ImageNode';
export {
  DEFAULT_MAX_IMAGE_BYTES,
  IMAGE_ACCEPT,
  INSERT_IMAGE_COMMAND,
  ImageUploadPlugin,
  isSupportedImageType,
  validateImageFile,
} from './assets/ImageUploadPlugin';
export type {ImageUploadPluginProps} from './assets/ImageUploadPlugin';
export type {AssetsConfig, AssetSummary} from './assets/types';
export {createHttpCommentsAdapter, CommentsApiError} from './comments/httpAdapter';
export type {HttpCommentsAdapterOptions} from './comments/httpAdapter';
export {useComments} from './comments/useComments';
export type {UseCommentsResult} from './comments/useComments';
export type {
  CommentAuthor,
  CommentReply,
  CommentThread,
  CommentsAdapter,
  CommentsConfig,
  CreateCommentInput,
  CreateReplyInput,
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
