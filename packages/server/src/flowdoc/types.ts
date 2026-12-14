import type {SerializedEditorState} from 'lexical';

import type {ProcessedImage, ProcessedPdf} from '../assets.js';
import type {AssetMimeType} from '../assets-types.js';
import type {PdfAnnotation} from '../pdf-annotations.js';

export const FLOWDOC_FORMAT = 'flowdoc';
export const FLOWDOC_FORMAT_VERSION = 1;
export const FLOWDOC_FILE_EXTENSION = '.flowdoc';
export const FLOWDOC_MANIFEST_FILE = 'manifest.json';
export const FLOWDOC_DOCUMENT_FILE = 'document.json';
export const FLOWDOC_COMMENTS_FILE = 'comments.json';
export const FLOWDOC_ANNOTATIONS_FILE = 'annotations.json';
export const FLOWDOC_HISTORY_FILE = 'history.json';
export const FLOWDOC_ASSETS_DIR = 'assets';
/**
 * Reserved document-key namespace for FlowDoc import staging. The import
 * service creates its document row under `${prefix}${import row id}` (in the
 * final bucket, with the final title) so asset/comment/history rows can
 * satisfy their foreign keys before activation; every read surface filters
 * this prefix until the activation transaction publishes the final location.
 */
export const FLOWDOC_STAGING_KEY_PREFIX = '__flowdoc_staging__/';

export type FlowdocProfile = 'content' | 'archive';

export type FlowdocFeatureName =
  | 'images'
  | 'pdfs'
  | 'hostAnchors'
  | 'blockIds'
  | 'comments'
  | 'pdfAnnotations'
  | 'history'
  | 'sealedBlocks';

export type FlowdocFeatures = {
  images: boolean;
  pdfs: boolean;
  hostAnchors: boolean;
  blockIds: boolean;
  comments: boolean;
  pdfAnnotations: boolean;
  history: boolean;
  sealedBlocks: boolean;
  /** Unknown optional features are preserved so newer writers round-trip. */
  [feature: string]: boolean;
};

export type FlowdocActor = {
  id: string;
  name: string;
  color?: string;
};

export type FlowdocSource = {
  documentId: string;
  bucket: string;
  key: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  exportedAt: string;
  revision: number | null;
  revisionSource: 'history' | 'stored';
  exportedBy: FlowdocActor;
};

export type FlowdocNodeType = {
  type: string;
  version: number;
};

export type FlowdocAssetEntry = {
  id: string;
  path: string;
  mimeType: AssetMimeType;
  byteSize: number;
  width: number;
  height: number;
  sha256: string;
};

export type FlowdocCommentsInfo = {
  included: boolean;
  file: typeof FLOWDOC_COMMENTS_FILE | null;
  count: number;
};

export type FlowdocAnnotationsInfo = {
  included: boolean;
  file: typeof FLOWDOC_ANNOTATIONS_FILE | null;
  count: number;
};

export type FlowdocHistoryInfo = {
  included: boolean;
  file: typeof FLOWDOC_HISTORY_FILE | null;
  versions: number;
};

export type FlowdocManifest = {
  format: typeof FLOWDOC_FORMAT;
  formatVersion: typeof FLOWDOC_FORMAT_VERSION;
  profile: FlowdocProfile;
  source: FlowdocSource;
  lexicalVersion: string;
  nodeTypes: FlowdocNodeType[];
  features: FlowdocFeatures;
  requiredFeatures: FlowdocFeatureName[];
  assets: FlowdocAssetEntry[];
  comments: FlowdocCommentsInfo;
  annotations: FlowdocAnnotationsInfo;
  history: FlowdocHistoryInfo;
  checksumAlgorithm: 'sha256';
  checksums: Record<string, string>;
  warnings: string[];
};

export type FlowdocCommentAuthor = FlowdocActor;

export type FlowdocCommentReply = {
  id: string;
  body: string;
  author: FlowdocCommentAuthor;
  createdAt: string;
};

export type FlowdocCommentAnchor =
  | {kind: 'text'}
  | {kind: 'image'; assetId: string; x: number; y: number}
  | {kind: 'pdf'; assetId: string; annotationId: string; page: number};

export type FlowdocCommentThread = {
  id: string;
  quote: string;
  body: string;
  author: FlowdocCommentAuthor;
  anchor: FlowdocCommentAnchor;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: FlowdocCommentReply[];
};

export type FlowdocCommentsFile = {
  threads: FlowdocCommentThread[];
};

export type FlowdocAnnotationsFile = {
  version: 1;
  annotations: PdfAnnotation[];
};

export type FlowdocHistoryVersion = {
  index: number;
  sourceVersionId: number;
  actor: FlowdocActor;
  actors: FlowdocActor[];
  summary: string;
  createdAt: string;
  document: SerializedEditorState;
};

export type FlowdocHistoryFile = {
  versions: FlowdocHistoryVersion[];
  /** Set when the writer kept only the newest versions to meet the cap. */
  historyTruncated?: boolean;
};

export type ParsedFlowdocAsset = {
  entry: FlowdocAssetEntry;
  bytes: Buffer;
  processed: ProcessedImage | ProcessedPdf;
};

export type ParsedFlowdoc = {
  manifest: FlowdocManifest;
  document: SerializedEditorState;
  assets: Map<string, ParsedFlowdocAsset>;
  comments: FlowdocCommentsFile | null;
  annotations: FlowdocAnnotationsFile | null;
  history: FlowdocHistoryFile | null;
  warnings: string[];
};

export type ImportPlan = {
  documentId: string;
  title: string;
  document: SerializedEditorState;
  assets: Array<{
    sourceId: string;
    newId: string;
    processed: ProcessedImage | ProcessedPdf;
  }>;
  comments: FlowdocCommentsFile | null;
  annotations: FlowdocAnnotationsFile | null;
  history: FlowdocHistoryFile | null;
  warnings: string[];
};
