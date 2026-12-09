import {randomUUID} from 'node:crypto';

import type {SerializedEditorState} from 'lexical';

import {
  assertContentProfileAnnotationsAbsent,
  remapAnnotations,
} from './annotations.js';
import {remapComments} from './comments.js';
import {remapDocumentState, stripCommentMarks} from './document.js';
import {FlowdocError} from './errors.js';
import {remapHistory} from './history.js';
import {readFlowdocLimits} from './limits.js';
import type {FlowdocLimits} from './limits.js';
import type {ImportPlan, ParsedFlowdoc} from './types.js';

export type ImportPlanOptions = {
  title: string;
  documentId?: string;
  generateId?: () => string;
  limits?: FlowdocLimits;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u;

type NodeRecord = Record<string, unknown>;

function invalidTitle(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidTitle', `Invalid title: ${message}`);
}

function invalidDocument(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidDocument', `Invalid import document: ${message}`);
}

function invalidAsset(message: string): FlowdocError {
  return new FlowdocError(422, 'AssetIntegrityError', `Invalid import asset: ${message}`);
}

function invalidComments(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidComments', `Invalid import comments: ${message}`);
}

function invalidAnnotations(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidAnnotations', `Invalid import annotations: ${message}`);
}

function isRecord(value: unknown): value is NodeRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function generateUuid(
  generateId: () => string,
  kind: 'asset' | 'document' | 'annotation',
): string {
  const id: unknown = generateId();
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    if (kind === 'annotation') {
      throw invalidAnnotations('generated annotation id must be a UUID');
    }
    throw kind === 'document'
      ? invalidDocument('generated document id must be a UUID')
      : invalidAsset('generated asset id must be a UUID');
  }
  return id;
}

function generateThreadId(generateId: () => string): string {
  const id: unknown = generateId();
  if (typeof id !== 'string' || !THREAD_ID_RE.test(id)) {
    throw invalidComments(`generated thread id must match ${THREAD_ID_RE}`);
  }
  return id;
}

function walkDocument(
  state: SerializedEditorState,
  visit: (node: NodeRecord) => void,
): void {
  const pending: unknown[] = [state.root];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (!isRecord(value) || visited.has(value)) {
      continue;
    }
    visited.add(value);
    visit(value);
    if (Array.isArray(value.children)) {
      pending.push(...value.children);
    }
  }
}

function collectMarkIds(state: SerializedEditorState): Set<string> {
  const markIds = new Set<string>();
  walkDocument(state, (node) => {
    if (!isRecord(node.$) || !Array.isArray(node.$.markIds)) {
      return;
    }
    for (const mark of node.$.markIds) {
      if (typeof mark === 'string') {
        markIds.add(mark);
      }
    }
  });
  return markIds;
}

function historyAssetWarnings(
  parsed: ParsedFlowdoc,
  assetIds: ReadonlyMap<string, string>,
): string[] {
  if (parsed.history === null) {
    return [];
  }
  const missing = new Set<string>();
  const warnings: string[] = [];
  for (const version of parsed.history.versions) {
    walkDocument(version.document, (node) => {
      if (
        node.type !== 'lce-image' ||
        typeof node.assetId !== 'string' ||
        assetIds.has(node.assetId) ||
        missing.has(node.assetId)
      ) {
        return;
      }
      missing.add(node.assetId);
      warnings.push(`history references missing asset ${node.assetId}`);
    });
  }
  return warnings;
}

function checkWarningLimit(warnings: string[], maxWarnings: number): void {
  if (warnings.length > maxWarnings) {
    throw new FlowdocError(
      413,
      'PayloadTooLarge',
      `Import produced too many warnings (limit ${maxWarnings})`,
    );
  }
}

/**
 * Build all changes needed to import a parsed archive as a new document.
 * This function performs no persistence or other I/O; callers supply the only
 * non-deterministic input through `generateId`.
 */
export function planImport(parsed: ParsedFlowdoc, options: ImportPlanOptions): ImportPlan {
  // Validate every caller-provided option before generating ids or remapping.
  if (
    typeof options.title !== 'string' ||
    options.title.trim() === '' ||
    options.title.length > 200 ||
    CONTROL_CHAR_RE.test(options.title)
  ) {
    throw invalidTitle('must be a non-empty string of at most 200 characters without controls');
  }
  if (
    options.documentId !== undefined &&
    (typeof options.documentId !== 'string' || !UUID_RE.test(options.documentId))
  ) {
    throw invalidDocument('documentId must be a UUID');
  }

  const limits = options.limits ?? readFlowdocLimits(process.env as NodeJS.ProcessEnv);
  const warnings = [...parsed.warnings];
  checkWarningLimit(warnings, limits.maxWarnings);
  const generateId = options.generateId ?? randomUUID;
  const documentId = options.documentId ?? generateUuid(generateId, 'document');
  if (documentId === parsed.manifest.source.documentId) {
    throw invalidDocument('document id reuses its source id');
  }

  const assetIds = new Map<string, string>();
  const assets: ImportPlan['assets'] = [];
  const sourceAssetIds = new Set(parsed.manifest.assets.map((entry) => entry.id));
  const newAssetIds = new Set<string>();
  for (const entry of parsed.manifest.assets) {
    const asset = parsed.assets.get(entry.id);
    if (asset === undefined) {
      throw invalidAsset(`manifest asset '${entry.id}' has no parsed asset`);
    }
    const newId = generateUuid(generateId, 'asset');
    if (sourceAssetIds.has(newId)) {
      throw invalidAsset(`generated asset id '${newId}' reuses a source id`);
    }
    if (newAssetIds.has(newId)) {
      throw invalidAsset(`generated asset id '${newId}' is duplicated`);
    }
    newAssetIds.add(newId);
    assetIds.set(entry.id, newId);
    assets.push({
      sourceId: entry.id,
      newId,
      processed: asset.processed,
    });
  }

  const isContent = parsed.manifest.profile === 'content';
  if (isContent) {
    assertContentProfileAnnotationsAbsent(parsed.annotations);
  }

  // Asset ids are allocated first. Annotation ids come next so the later
  // comment remap can translate every PDF anchor through a complete map.
  const annotationIds = new Map<string, string>();
  const newAnnotationIds = new Set<string>();
  const sourceAnnotationIds = new Set(
    parsed.annotations?.annotations.map((annotation) => annotation.id) ?? [],
  );
  if (!isContent) {
    for (const annotation of parsed.annotations?.annotations ?? []) {
      const newId = generateUuid(generateId, 'annotation');
      if (sourceAnnotationIds.has(newId)) {
        throw invalidAnnotations(`generated annotation id '${newId}' reuses a source id`);
      }
      if (newAnnotationIds.has(newId)) {
        throw invalidAnnotations(`generated annotation id '${newId}' is duplicated`);
      }
      newAnnotationIds.add(newId);
      annotationIds.set(annotation.id, newId);
    }
  }
  const annotations =
    isContent || parsed.annotations === null
      ? null
      : remapAnnotations(parsed.annotations, {assetIds, annotationIds});

  const sourceDocument = isContent
    ? stripCommentMarks(parsed.document).document
    : parsed.document;
  const markedThreadIds = isContent ? new Set<string>() : collectMarkIds(parsed.document);
  const threadIds = new Map<string, string>();
  const newThreadIds = new Set<string>();
  const sourceCommentIds = new Set<string>();
  if (!isContent) {
    for (const thread of parsed.comments?.threads ?? []) {
      sourceCommentIds.add(thread.id);
      for (const reply of thread.replies) {
        sourceCommentIds.add(reply.id);
      }
    }
    for (const thread of parsed.comments?.threads ?? []) {
      const newId = generateThreadId(generateId);
      if (sourceCommentIds.has(newId)) {
        throw invalidComments(`generated thread id '${newId}' reuses a source id`);
      }
      if (newThreadIds.has(newId)) {
        throw invalidComments(`generated thread id '${newId}' is duplicated`);
      }
      newThreadIds.add(newId);
      threadIds.set(thread.id, newId);
    }
  }

  const maps = {assetIds, threadIds};
  const remappedDocument = remapDocumentState(sourceDocument, maps);
  const generateReplyId = () => {
    const id = generateId();
    if (sourceCommentIds.has(id)) {
      throw invalidComments(`generated reply id '${id}' reuses a source id`);
    }
    return id;
  };
  const comments =
    isContent || parsed.comments === null
      ? null
      : remapComments(parsed.comments, {
          ...maps,
          annotationIds,
          generateId: generateReplyId,
        });

  const missingHistoryWarnings = isContent
    ? []
    : historyAssetWarnings(parsed, assetIds);
  const remappedHistory =
    isContent || parsed.history === null ? null : remapHistory(parsed.history, maps);

  warnings.push(...remappedDocument.warnings);
  checkWarningLimit(warnings, limits.maxWarnings);
  if (!isContent) {
    for (const thread of parsed.comments?.threads ?? []) {
      if (!markedThreadIds.has(thread.id)) {
        warnings.push(`comment thread without mark ${thread.id}`);
      }
    }
  }
  warnings.push(...missingHistoryWarnings);
  checkWarningLimit(warnings, limits.maxWarnings);
  if (remappedHistory !== null) {
    warnings.push(...remappedHistory.warnings);
  }
  checkWarningLimit(warnings, limits.maxWarnings);

  return {
    documentId,
    title: options.title.trim(),
    document: remappedDocument.document,
    assets,
    comments,
    annotations,
    history: remappedHistory?.file ?? null,
    warnings,
  };
}
