/**
 * Shared template and projection types.
 *
 * Everything here is JSON-serializable so it can travel through HTTP, the
 * publish script, and the tree creation path without translation.
 */

import type {TreeTemplateManifest} from './tree-manifest.js';

/** A string, or a map of the locales a template currently supports. */
export type LocalizedText = string | {en?: string; ar?: string};

export type TemplateBlockType =
  | 'heading'
  | 'paragraph'
  | 'bulleted-list'
  | 'numbered-list'
  | 'table';

export type TemplateBlock = {
  key: string;
  type: TemplateBlockType;
  /** Heading level, 1-6. Only valid for `heading`. */
  level?: number;
  label: LocalizedText;
  required: boolean;
  instructions?: LocalizedText;
  initialText?: LocalizedText;
  /** Only valid for list blocks. */
  initialItems?: string[];
  /** Required for table blocks. */
  table?: {columns: string[]; initialRows?: string[][]};
  /** A protected section block starts locked and needs an explicit unlock. */
  readonly?: boolean;
};

export type CheckKind =
  | 'block_present'
  | 'block_filled'
  | 'block_min_words'
  | 'table_min_rows'
  | 'table_required_cells';

/** A check is blocking unless it explicitly opts into advisory. */
export type CheckSeverity = 'blocking' | 'advisory';

export type TemplateCheck = {
  id: string;
  kind: CheckKind;
  /** The manifest block key the check applies to. */
  block: string;
  /** Required for `block_min_words` and `table_min_rows`. */
  min?: number;
  /** Required for `table_required_cells`. */
  columns?: string[];
  message: string;
  severity?: CheckSeverity;
};

export type TemplateScope = 'bucket' | 'deployment';
export type TemplateStatus = 'draft' | 'published' | 'deprecated';

/** A row from the `templates` registry. */
export type TemplateRecord = {
  templateId: string;
  version: string;
  scope: TemplateScope;
  bucket: string | null;
  status: TemplateStatus;
  label: LocalizedText;
  manifest: TreeTemplateManifest;
  manifestHash: string;
  createdBy: string | null;
  createdAt: string;
  publishedAt: string | null;
};

export type ProjectedAsset = {
  id: string;
  sha256: string;
};

export type ProjectedAnchor = {
  anchorType: string;
  ref: string;
  label?: string;
  display?: string;
  pinnedVersion?: string;
};

/**
 * One ordered inline token. The digest binds this representation rather than
 * flattened text: a link URL, a format change on one run, or moving an image or
 * anchor within a paragraph must stale the approval.
 */
export type ProjectedInline =
  | {type: 'text'; text: string; format: string[]}
  | {type: 'linebreak'}
  | {type: 'tab'}
  | {
      type: 'link';
      href: string;
      title: string | null;
      children: ProjectedInline[];
    }
  | {type: 'image'; assetId: string}
  | {
      type: 'anchor';
      anchorType: string;
      ref: string;
      label: string;
      display: string;
    };

export type ProjectedListItem = {
  /** Nesting depth; 0 for a top-level item. */
  depth: number;
  /** Lexical's visual indent, which can differ from nesting depth. */
  indent: number;
  /** Check-list state, or null for bullet/numbered lists. */
  checked: boolean | null;
  inline: ProjectedInline[];
};

export type ProjectedTableCellAttrs = {
  colSpan: number;
  rowSpan: number;
  header: boolean;
};

export type ProjectedTable = {
  columns: string[];
  rows: string[][];
  /** Inline content of the header row, cell by cell. Always set by projection. */
  columnInline?: ProjectedInline[][];
  /** Inline content of each body row, cell by cell. Always set by projection. */
  rowInline?: ProjectedInline[][][];
  /** Structural cell attributes (spans/header) for the header row. */
  columnCellAttrs?: ProjectedTableCellAttrs[];
  /** Structural cell attributes (spans/header) for each body row. */
  rowCellAttrs?: ProjectedTableCellAttrs[][];
};

/** The canonical, reviewable shape of one live document block. */
export type BlockProjection = {
  blockId: string;
  type: string;
  attrs: Record<string, unknown>;
  text: string;
  format: string[];
  /** Ordered inline content for non-list, non-table blocks (always set). */
  inline?: ProjectedInline[];
  /** Ordered list items with depth/checked state (always set for lists). */
  listItems?: ProjectedListItem[] | null;
  table: ProjectedTable | null;
  assets: ProjectedAsset[];
  anchors: ProjectedAnchor[];
};

/**
 * A path-qualified manifest validation failure. `path` uses a JSONPath-like
 * `$.sectionTypes.overview.blocks[0].key` form so callers and publish scripts
 * can point at a field.
 */
export class TemplateValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(path === '$' ? message : `${path}: ${message}`);
    this.name = 'TemplateValidationError';
    this.path = path;
  }
}
