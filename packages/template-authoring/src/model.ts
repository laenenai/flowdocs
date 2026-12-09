import {TemplateAuthoringHttpError} from './errors.js';
import type {
  LocalizedText,
  TemplateScope,
  TemplateSourceError,
  TemplateSourceFormat,
} from './types.js';

/** One block inside a section type. */
export type ManifestBlockSummary = {
  key: string;
  label: string;
  type: string;
  required: boolean;
};

/** One check inside a section type. */
export type ManifestCheckSummary = {
  id: string;
  kind: string;
  block: string;
  severity: string;
};

/** One section type: its review mode and the blocks/checks it owns. */
export type ManifestSectionTypeSummary = {
  key: string;
  label: string;
  review: string;
  blocks: ManifestBlockSummary[];
  checks: ManifestCheckSummary[];
};

/**
 * A render-ready digest of an authored schema-1 tree manifest. Every reader
 * is defensive: the model summarizes whatever the server returned (or
 * half-typed source the author is working toward) and never throws, so the
 * preview can only degrade, never crash.
 */
export type ManifestSummary = {
  schema: 1 | null;
  kind: 'tree' | 'unknown';
  id: string; version: string; label: string; defaultLocale: string | null;
  sectionTypes: ManifestSectionTypeSummary[];
  roles: Array<{key: string; label: string; capabilities: string[]}>;
  placements: Array<{key: string; label: string; type: string; depth: number; required: boolean | null}>;
  requiredCount: number; optionalCount: number;
};

type ManifestRecord = Record<string, unknown>;
type Placement = ManifestSummary['placements'][number];

function isRecord(value: unknown): value is ManifestRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readLabel(value: unknown): string {
  return localizedText(value as LocalizedText | null | undefined);
}

/**
 * Resolve display text: the English entry first, then any non-blank string,
 * trimmed for summary display. Returns `''` when nothing usable exists.
 */
export function localizedText(value: LocalizedText | null | undefined): string {
  if (typeof value === 'string') return value.trim();
  if (!isRecord(value)) return '';
  const english = value['en'];
  if (typeof english === 'string' && english.trim() !== '') return english.trim();
  for (const candidate of Object.values(value)) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.trim();
    }
  }
  return '';
}

/** The validate request body: exactly the source and its format. */
export function validateBody(input: {
  source: string;
  format: TemplateSourceFormat;
}): {source: string; format: TemplateSourceFormat} {
  return {source: input.source, format: input.format};
}

/**
 * The publish request body. Deployment scope must not carry a bucket (the
 * server rejects the request outright), and a bucket scope only includes the
 * bucket when one was actually chosen.
 */
export function authoringBody(input: {
  source: string;
  format: TemplateSourceFormat;
  scope: TemplateScope;
  bucket?: string;
}): {source: string; format: TemplateSourceFormat; scope: TemplateScope; bucket?: string} {
  const body: {
    source: string;
    format: TemplateSourceFormat;
    scope: TemplateScope;
    bucket?: string;
  } = {source: input.source, format: input.format, scope: input.scope};
  if (input.scope === 'bucket' && typeof input.bucket === 'string' && input.bucket !== '') {
    body.bucket = input.bucket;
  }
  return body;
}

/** `$.path: message` per line; root-path errors keep just the message. */
export function formatValidationErrors(errors: readonly TemplateSourceError[]): string {
  const lines: string[] = [];
  for (const error of errors) {
    lines.push(error.path === '$' || error.path === '' ? error.message : `${error.path}: ${error.message}`);
  }
  return lines.join('\n');
}

/**
 * Human guidance for a failed publish: actionable copy for the credential and
 * conflict cases the registry actually returns, the attached validation
 * errors for rejected source, and the underlying message for anything else.
 */
export function describePublishError(error: unknown): string {
  if (error instanceof TemplateAuthoringHttpError) {
    if (error.status === 401) {
      return 'Your session has expired. Sign in again, then retry the publish.';
    }
    if (error.status === 403) {
      return 'Publishing templates requires the service token or a bucket-wide owner grant.';
    }
    if (error.status === 409 && error.code === 'TemplateVersionExists') {
      return 'This template version is already published with a different manifest. Publish a new version instead.';
    }
    if (error.status === 409 && error.code === 'TemplateVersionConflict') {
      return 'This template id and version already exist in another scope, bucket, or state. Choose a new id or version.';
    }
    if (error.errors.length > 0) {
      return `The template source is invalid:\n${formatValidationErrors(error.errors)}`;
    }
  }
  if (error instanceof Error && error.message !== '') return error.message;
  return 'Publishing failed. Check your connection and try again.';
}

/** Schema 1 is the only supported manifest. Anything else is unknown. */
function readSchema(value: unknown): 1 | null {
  return value === 1 ? 1 : null;
}

function readBlocks(value: unknown): ManifestBlockSummary[] {
  if (!Array.isArray(value)) return [];
  const blocks: ManifestBlockSummary[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    blocks.push({
      key: readString(entry.key),
      label: readLabel(entry.label),
      type: readString(entry.type),
      required: entry.required === true,
    });
  }
  return blocks;
}

function readChecks(value: unknown): ManifestCheckSummary[] {
  if (!Array.isArray(value)) return [];
  const checks: ManifestCheckSummary[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const severity = readString(entry.severity);
    checks.push({
      id: readString(entry.id),
      kind: readString(entry.kind),
      block: readString(entry.block),
      severity: severity === '' ? 'blocking' : severity,
    });
  }
  return checks;
}

function readSectionTypes(value: unknown): ManifestSectionTypeSummary[] {
  if (!isRecord(value)) return [];
  const sectionTypes: ManifestSectionTypeSummary[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    sectionTypes.push({
      key,
      label: readLabel(entry.label),
      review: readString(entry.review),
      blocks: readBlocks(entry.blocks),
      checks: readChecks(entry.checks),
    });
  }
  return sectionTypes;
}

function readRoles(value: unknown): ManifestSummary['roles'] {
  if (!isRecord(value)) return [];
  const roles: ManifestSummary['roles'] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    const capabilities = Array.isArray(entry.capabilities)
      ? entry.capabilities.filter((capability): capability is string => typeof capability === 'string')
      : [];
    roles.push({key, label: readLabel(entry.label), capabilities});
  }
  return roles;
}

/** A presence is only meaningful when it names a known policy value. */
function readPresence(candidates: readonly unknown[]): 'required' | 'optional' | null {
  for (const candidate of candidates) {
    if (candidate === 'required' || candidate === 'optional') return candidate;
  }
  return null;
}

/**
 * Walk the tree root-first (depth-first pre-order). A placement's effective
 * presence follows the server's chain: its own policy, its section type's
 * policy, then the manifest baseline. `required` is `null` when the chain has
 * nothing to say.
 */
function readPlacements(manifest: ManifestRecord): Placement[] {
  const tree = isRecord(manifest.tree) ? manifest.tree : null;
  const rootNode = tree !== null && isRecord(tree.root) ? tree.root : null;
  if (rootNode === null) return [];
  const sectionTypes = isRecord(manifest.sectionTypes) ? manifest.sectionTypes : null;
  const baseline = isRecord(manifest.authoring) ? manifest.authoring.presence : undefined;
  const sectionTypePresence = (type: unknown): unknown => {
    if (sectionTypes === null || typeof type !== 'string') return undefined;
    const entry = sectionTypes[type];
    return isRecord(entry) && isRecord(entry.authoring) ? entry.authoring.presence : undefined;
  };
  const placements: Placement[] = [];
  const visit = (node: ManifestRecord, depth: number): void => {
    const own = isRecord(node.authoring) ? node.authoring.presence : undefined;
    const typePresence = sectionTypePresence(node.type);
    const presence = readPresence([own, typePresence, baseline]);
    placements.push({
      key: readString(node.key),
      label: readLabel(node.label),
      type: readString(node.type),
      depth,
      required: presence === 'required' ? true : presence === 'optional' ? false : null,
    });
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) {
      if (isRecord(child)) visit(child, depth + 1);
    }
  };
  visit(rootNode, 0);
  return placements;
}

/**
 * Count the authoring choices below the root. The root placement always
 * exists, so it is not a choice; everything else counts as required or
 * optional the way the server's registry summary does.
 */
function treeCounts(placements: readonly Placement[]): {requiredCount: number; optionalCount: number} {
  let requiredCount = 0;
  let considered = 0;
  for (const placement of placements) {
    if (placement.depth === 0) continue;
    considered += 1;
    if (placement.required === true) requiredCount += 1;
  }
  return {requiredCount, optionalCount: considered - requiredCount};
}

/**
 * Summarize a schema-1 tree manifest for preview: section types with their
 * blocks/checks/review mode, the ACL role matrix, and the placement outline.
 * Schema 2/3 documents and anything else degrade to `kind: 'unknown'`.
 */
export function summarizeManifest(manifest: unknown): ManifestSummary {
  const root = isRecord(manifest) ? manifest : {};
  const schema = readSchema(root.schema);
  const isTree = schema === 1 && root.kind === 'tree';
  const placements = isTree ? readPlacements(root) : [];
  const counts = treeCounts(placements);
  return {
    schema: isTree ? 1 : null,
    kind: isTree ? 'tree' : 'unknown',
    id: readString(root.id),
    version: readString(root.version),
    label: readLabel(root.label),
    defaultLocale: typeof root.defaultLocale === 'string' ? root.defaultLocale : null,
    sectionTypes: isTree ? readSectionTypes(root.sectionTypes) : [],
    roles: isTree ? readRoles(root.acl) : [],
    placements,
    requiredCount: counts.requiredCount,
    optionalCount: counts.optionalCount,
  };
}
