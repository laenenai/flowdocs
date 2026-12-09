/** A built-in mark name, or a typed mark for a future extension. */
export type CanonicalMark =
  | string
  | {type: string; attrs?: Record<string, unknown>};

export type CanonicalText = {
  type: 'text';
  text: string;
  marks?: CanonicalMark[];
};

export type CanonicalLineBreak = {type: 'linebreak'};
export type CanonicalTab = {type: 'tab'};

export type CanonicalLink = {
  type: 'link';
  href: string;
  title: string | null;
  autoLink?: boolean;
  content: CanonicalInline[];
};

export type CanonicalImage = {
  type: 'image';
  assetId: string;
  /** Null when the asset is historical or has been purged. */
  sha256: string | null;
  assetStatus: 'present' | 'missing';
  alt?: string;
  title?: string;
  width?: number | null;
  height?: number | null;
};

export type CanonicalMention = {
  type: 'mention';
  id: string;
  label: string;
};

export type CanonicalAnchor = {
  type: 'anchor';
  anchorType: string;
  ref: string;
  label: string;
  display: string;
  pinnedVersion?: string;
};

/** Escape hatch for a type this consumer does not understand. */
export type CanonicalUnknownInline = {
  type: 'unknown';
  nodeType: string;
  meta: Record<string, unknown>;
};

export type CanonicalInline =
  | CanonicalText
  | CanonicalLineBreak
  | CanonicalTab
  | CanonicalLink
  | CanonicalImage
  | CanonicalMention
  | CanonicalAnchor
  | CanonicalUnknownInline;

export type CanonicalBlock = {
  /** Every block has a stable id, including containers. */
  id: string;
  type: string;
  attrs: Record<string, unknown>;
  /** Inline content for leaf blocks and list items. */
  content?: CanonicalInline[];
  /** Child blocks for containers, nested lists under list items, and table cells. */
  children?: CanonicalBlock[];
  /** Type-specific data a consumer may not understand. */
  meta?: Record<string, unknown>;
};

export type CanonicalDocument = {
  schemaVersion: 1;
  blocks: CanonicalBlock[];
};

export type CanonicalValidationIssue = {
  path: string;
  message: string;
};

export class CanonicalValidationError extends Error {
  readonly issues: CanonicalValidationIssue[];

  constructor(issues: CanonicalValidationIssue[]) {
    super(
      issues.length === 0
        ? 'Invalid canonical document'
        : `Invalid canonical document: ${issues
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join('; ')}`,
    );
    this.name = 'CanonicalValidationError';
    this.issues = issues;
  }
}
