import './editor.css';

export type {
  CollaborativeEditorProps,
  CollaborativeUser,
  EditorStatus,
} from './types';
export {CollaborativeEditor} from './CollaborativeEditor';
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
