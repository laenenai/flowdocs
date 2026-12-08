import {randomUUID} from 'node:crypto';

import {Hocuspocus} from '@hocuspocus/server';
import {blockIdState} from '@lexical/extension';
import {$createListItemNode, $createListNode} from '@lexical/list';
import {$createHeadingNode} from '@lexical/rich-text';
import {
  $createTableNodeWithDimensions,
  $isTableCellNode,
  $isTableRowNode,
} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $setState,
  type LexicalNode,
} from 'lexical';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import type {Actor} from '../auth.js';
import type {AccessClaims} from '../auth-types.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {$createImageNode} from '../image-node.js';
import {$createSectionNode} from '../section-node.js';
import {manifestDigest} from './digest.js';
import {deriveDocumentStatus, getRequirements} from './requirements.js';
import type {
  StatusEvent,
  StatusEventType,
  TemplateBlockInstance,
  TemplateCheck,
  DocumentTemplateManifest,
} from './types.js';

const mocks = vi.hoisted(() => ({query: vi.fn()}));

vi.mock('../db-pool.js', () => ({
  pool: {
    query: mocks.query,
    connect: vi.fn(async () => ({query: mocks.query, release: vi.fn()})),
  },
}));

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const ACTOR: Actor = {color: '#2563eb', id: 'user-author', name: 'Ada'};

const BLOCK_IDS = {
  purpose: 'block-purpose',
  scope: 'block-scope',
  risks: 'block-risks',
  appendix: 'block-appendix',
  extra: 'block-extra',
  image: 'block-image',
  removed: 'block-removed',
} as const;

function baseManifest(checks: TemplateCheck[] = []): DocumentTemplateManifest {
  return {
    schema: 1,
    id: 'controlled-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy', ar: 'سياسة مضبوطة'},
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {
        key: 'purpose',
        type: 'heading',
        level: 1,
        label: {en: 'Purpose'},
        required: true,
        instructions: {en: 'State why this policy exists.'},
      },
      {
        key: 'scope',
        type: 'paragraph',
        label: {en: 'Scope'},
        required: true,
        instructions: {en: 'Say what is in scope.'},
      },
      {
        key: 'risks',
        type: 'table',
        label: {en: 'Risks'},
        required: true,
        instructions: {en: 'List each risk.'},
        table: {columns: ['Risk', 'Mitigation', 'Owner']},
      },
      {
        key: 'appendix',
        type: 'paragraph',
        label: {en: 'Appendix'},
        required: false,
      },
    ],
    checks,
  };
}

const DEFAULT_CHECKS: TemplateCheck[] = [
  {
    id: 'purpose_words',
    kind: 'block_min_words',
    block: 'purpose',
    min: 2,
    message: 'The purpose needs at least two words.',
  },
  {
    id: 'scope_filled',
    kind: 'block_filled',
    block: 'scope',
    message: 'The scope is empty.',
  },
  {
    id: 'risks_rows',
    kind: 'table_min_rows',
    block: 'risks',
    min: 1,
    message: 'List at least one risk.',
  },
  {
    id: 'risks_cells',
    kind: 'table_required_cells',
    block: 'risks',
    columns: ['Mitigation', 'Owner'],
    message: 'Every risk needs a mitigation and an owner.',
  },
];

const SECTIONED_BLOCK_IDS = {
  budget: 'block-budget',
  assumptions: 'block-assumptions',
  jurisdiction: 'block-jurisdiction',
} as const;

const SECTIONED_MANIFEST: DocumentTemplateManifest = {
  schema: 2,
  id: 'sectioned-policy',
  version: '2.0.0',
  defaultLocale: 'en',
  label: {en: 'Sectioned policy'},
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [
    {
      key: 'finance',
      label: {en: 'Finance'},
      instructions: {en: 'Budget and assumptions.'},
      lockOverrideRoles: ['finance-reviewer'],
    },
    {
      key: 'legal',
      label: {en: 'Legal'},
      instructions: {en: 'Governing law.'},
    },
  ],
  acl: {
    'finance-reviewer': {
      label: {en: 'Finance reviewer'},
      sections: {finance: ['edit', 'review']},
    },
  },
  blocks: [
    {
      key: 'budget',
      section: 'finance',
      type: 'table',
      required: true,
      readonly: true,
      label: {en: 'Budget'},
      instructions: {en: 'One row per cost centre.'},
      table: {columns: ['Cost centre', 'Amount'], initialRows: [['Platform', '120000']]},
    },
    {
      key: 'assumptions',
      section: 'finance',
      type: 'paragraph',
      required: true,
      label: {en: 'Assumptions'},
      instructions: {en: 'List the modelling assumptions.'},
    },
    {
      key: 'jurisdiction',
      section: 'legal',
      type: 'paragraph',
      required: true,
      label: {en: 'Jurisdiction'},
      instructions: {en: 'State the governing law.'},
    },
  ],
  checks: [],
} as unknown as DocumentTemplateManifest;

type LiveBlock =
  | {id: string; kind: 'heading'; text: string}
  | {id: string; kind: 'paragraph'; text: string}
  | {id: string; kind: 'list'; items: string[]}
  | {id: string; kind: 'table'; columns: string[]; rows: string[][]}
  | {id: string; kind: 'image'; assetId: string};

function baseLiveBlocks(overrides: {
  scope?: string;
  purpose?: string;
  includeScope?: boolean;
  includeAppendix?: boolean;
  tableRows?: string[][];
  extra?: LiveBlock[];
  image?: string;
} = {}): LiveBlock[] {
  const blocks: LiveBlock[] = [
    {
      id: BLOCK_IDS.purpose,
      kind: 'heading',
      text: overrides.purpose ?? 'Controlled policy',
    },
  ];
  if (overrides.includeScope !== false) {
    blocks.push({
      id: BLOCK_IDS.scope,
      kind: 'paragraph',
      text: overrides.scope ?? 'This policy covers all staff.',
    });
  }
  blocks.push({
    id: BLOCK_IDS.risks,
    kind: 'table',
    columns: ['Risk', 'Mitigation', 'Owner'],
    rows: overrides.tableRows ?? [['Vendor lock-in', 'Multi-vendor', 'Ada']],
  });
  if (overrides.includeAppendix !== false) {
    blocks.push({
      id: BLOCK_IDS.appendix,
      kind: 'paragraph',
      text: 'Optional supporting notes.',
    });
  }
  if (overrides.image !== undefined) {
    blocks.push({id: BLOCK_IDS.image, kind: 'image', assetId: overrides.image});
  }
  blocks.push(...(overrides.extra ?? []));
  return blocks;
}

function blockInstances(manifest: DocumentTemplateManifest): TemplateBlockInstance[] {
  const ids: Record<string, string> = {
    purpose: BLOCK_IDS.purpose,
    scope: BLOCK_IDS.scope,
    risks: BLOCK_IDS.risks,
    appendix: BLOCK_IDS.appendix,
  };
  return manifest.blocks.map((block, ordinal) => ({
    blockId: ids[block.key] ?? `block-${block.key}`,
    positionKey: block.key,
    blockType: block.type,
    ordinal,
    required: block.required,
    label: block.label,
    instructions: block.instructions ?? null,
    sectionKey: block.section ?? null,
    readonly: block.readonly ?? false,
  }));
}

function $fillCell(cell: LexicalNode | null, text: string): void {
  if (cell === null || !$isTableCellNode(cell)) {
    return;
  }
  cell.clear();
  cell.append($createParagraphNode().append($createTextNode(text)));
}

function appendBlock(node: LexicalNode, blockId: string): void {
  $setState(node, blockIdState, blockId);
  $getRoot().append(node);
}

function buildDocument(blocks: LiveBlock[]): void {
  $getRoot().clear();
  for (const block of blocks) {
    switch (block.kind) {
      case 'heading':
        appendBlock(
          $createHeadingNode('h1').append($createTextNode(block.text)),
          block.id,
        );
        break;
      case 'paragraph':
        appendBlock(
          $createParagraphNode().append($createTextNode(block.text)),
          block.id,
        );
        break;
      case 'list': {
        const list = $createListNode('bullet');
        for (const item of block.items) {
          list.append($createListItemNode().append($createTextNode(item)));
        }
        appendBlock(list, block.id);
        break;
      }
      case 'table': {
        const table = $createTableNodeWithDimensions(
          1 + block.rows.length,
          block.columns.length,
          true,
        );
        const [header, ...body] = table.getChildren();
        if ($isTableRowNode(header)) {
          block.columns.forEach((column, index) => {
            $fillCell(header.getChildAtIndex(index), column);
          });
        }
        body.forEach((row, rowIndex) => {
          if (!$isTableRowNode(row)) {
            return;
          }
          block.rows[rowIndex]?.forEach((cell, index) => {
            $fillCell(row.getChildAtIndex(index), cell);
          });
        });
        appendBlock(table, block.id);
        break;
      }
      case 'image':
        appendBlock(
          $createParagraphNode().append(
            $createImageNode(block.assetId, 'Logo', null, null),
          ),
          block.id,
        );
        break;
    }
  }
}

function buildSectionedDocument(): void {
  $getRoot().clear();

  const finance = $createSectionNode({
    sectionKey: 'finance',
    label: 'Finance',
  });
  const budget = $createTableNodeWithDimensions(2, 2, true);
  const [header, body] = budget.getChildren();
  if ($isTableRowNode(header)) {
    $fillCell(header.getChildAtIndex(0), 'Cost centre');
    $fillCell(header.getChildAtIndex(1), 'Amount');
  }
  if ($isTableRowNode(body)) {
    $fillCell(body.getChildAtIndex(0), 'Platform');
    $fillCell(body.getChildAtIndex(1), '120000');
  }
  $setState(budget, blockIdState, SECTIONED_BLOCK_IDS.budget);
  finance.append(budget);
  const assumptions = $createParagraphNode().append(
    $createTextNode('Modelling notes'),
  );
  $setState(assumptions, blockIdState, SECTIONED_BLOCK_IDS.assumptions);
  finance.append(assumptions);
  $getRoot().append(finance);

  const legal = $createSectionNode({sectionKey: 'legal', label: 'Legal'});
  const jurisdiction = $createParagraphNode().append(
    $createTextNode('Governing law'),
  );
  $setState(jurisdiction, blockIdState, SECTIONED_BLOCK_IDS.jurisdiction);
  legal.append(jurisdiction);
  $getRoot().append(legal);
}

type SignoffRow = {
  id: string;
  document_id: string;
  block_id: string;
  stage: string;
  decision: 'approved' | 'changes_requested';
  reviewer_id: string;
  reviewer_name: string;
  content_digest: string;
  template_version: string;
  reason: string | null;
  created_at: Date;
};

type EventRow = {
  id: string;
  document_id: string;
  event: 'submit' | 'accept' | 'return' | 'reopen';
  actor_id: string;
  actor_name: string;
  reason: string | null;
  manifest_digest: string;
  snapshot: Record<string, unknown> | null;
  created_at: Date;
};

type CommentRow = {
  id: string;
  document_id: string;
  block_id: string | null;
  quote: string;
  blocking: boolean;
  resolved: boolean;
  created_at: Date;
};

type SectionRow = {
  section_key: string;
  ordinal: number;
  label: unknown;
  instructions: unknown | null;
  lock_override_roles: unknown | null;
};

type DbState = {
  document: {
    template_id: string | null;
    template_version: string | null;
    created_by: string | null;
    acceptance_invalidated_at: Date | null;
    digest_version: number;
    workflow_id: string | null;
    workflow_version: number | null;
  };
  manifest: DocumentTemplateManifest | null;
  templateLabel: unknown;
  templateHash: string;
  instances: TemplateBlockInstance[];
  sections: SectionRow[];
  locked: Map<string, boolean>;
  signoffs: SignoffRow[];
  events: EventRow[];
  comments: CommentRow[];
  assets: Array<{id: string; sha256: string}>;
};

let state: DbState;
let hocuspocus: Hocuspocus;
let currentDocumentId: string;
let sequence: number;

function resetState(
  manifest: DocumentTemplateManifest | null = baseManifest(DEFAULT_CHECKS),
  digestVersion = 1,
) {
  sequence = 0;
  const instances = manifest === null ? [] : blockInstances(manifest);
  state = {
    document: {
      template_id: manifest?.id ?? null,
      template_version: manifest?.version ?? null,
      created_by: 'user-author',
      acceptance_invalidated_at: null,
      digest_version: digestVersion,
      workflow_id: manifest?.workflow?.id ?? null,
      workflow_version: manifest?.workflow?.version ?? null,
    },
    manifest,
    templateLabel: manifest?.label ?? '',
    templateHash: manifest === null ? '' : `hash-${manifest.id}`,
    instances,
    sections:
      manifest?.sections?.map((section, ordinal) => ({
        section_key: section.key,
        ordinal,
        label: section.label,
        instructions: section.instructions ?? null,
        lock_override_roles: section.lockOverrideRoles ?? null,
      })) ?? [],
    locked: new Map(
      instances
        .filter((instance) => instance.readonly)
        .map((instance) => [instance.blockId, true]),
    ),
    signoffs: [],
    events: [],
    comments: [],
    assets: [],
  };
}

function stamp(): Date {
  sequence += 1;
  return new Date(Date.UTC(2026, 11, 6, 10, 0, sequence));
}

function signoff(
  blockId: string,
  contentDigest: string,
  decision: 'approved' | 'changes_requested' = 'approved',
  reason: string | null = null,
): SignoffRow {
  return {
    id: `signoff-${sequence + 1}`,
    document_id: currentDocumentId,
    block_id: blockId,
    stage: 'approval',
    decision,
    reviewer_id: 'user-reviewer',
    reviewer_name: 'Rae',
    content_digest: contentDigest,
    template_version: state.manifest?.version ?? '1.0.0',
    reason,
    created_at: stamp(),
  };
}

function statusEvent(
  event: EventRow['event'],
  digest: string,
  reason: string | null = null,
): EventRow {
  return {
    id: `event-${sequence + 1}`,
    document_id: currentDocumentId,
    event,
    actor_id: event === 'submit' ? 'user-author' : 'user-reviewer',
    actor_name: event === 'submit' ? 'Ada' : 'Rae',
    reason,
    manifest_digest: digest,
    snapshot: null,
    created_at: stamp(),
  };
}

function statusEventFixture(
  event: StatusEventType,
  digest: string,
): StatusEvent {
  return {
    id: `fixture-${event}`,
    documentId: DOCUMENT_ID,
    event,
    actorId: 'user-reviewer',
    actorName: 'Rae',
    reason: null,
    manifestDigest: digest,
    snapshot: null,
    createdAt: '2026-12-06T10:00:00.000Z',
  };
}

function comment(
  overrides: Partial<CommentRow> = {},
): CommentRow {
  return {
    id: `thread-${sequence + 1}`,
    document_id: currentDocumentId,
    block_id: BLOCK_IDS.purpose,
    quote: 'Too vague',
    blocking: true,
    resolved: false,
    created_at: stamp(),
    ...overrides,
  };
}

function installQueries(): void {
  mocks.query.mockImplementation(async (sql: string) => {
    // withLiveDocument takes the Postgres agent lock around every call.
    // The live-document base check reads the stored state through the
    // agent-lock client. These suites have no persisted state.
    if (sql.includes('document_keys')) {
      return {rowCount: 0, rows: []};
    }
    if (sql.includes('pg_try_advisory_lock')) {
      return {rowCount: 1, rows: [{locked: true}]};
    }
    if (sql.includes('pg_advisory_unlock')) {
      return {rowCount: 1, rows: [{pg_advisory_unlock: true}]};
    }
    if (sql.startsWith('UPDATE documents')) {
      state.document.acceptance_invalidated_at = new Date(
        Date.UTC(2026, 11, 6, 11, 0, 0),
      );
      return {
        rowCount: 1,
        rows: [
          {acceptance_invalidated_at: state.document.acceptance_invalidated_at},
        ],
      };
    }
    if (sql.includes('FROM documents')) {
      return {rowCount: 1, rows: [state.document]};
    }
    if (sql.includes('FROM document_blocks')) {
      const rows = state.instances.map((instance) => ({
        block_id: instance.blockId,
        position_key: instance.positionKey,
        block_type: instance.blockType,
        ordinal: instance.ordinal,
        required: instance.required,
        label: instance.label,
        instructions: instance.instructions,
        section_key: instance.sectionKey,
        readonly: instance.readonly,
        locked: state.locked.get(instance.blockId) ?? false,
      }));
      return {rowCount: rows.length, rows};
    }
    if (sql.includes('FROM document_sections')) {
      return {rowCount: state.sections.length, rows: state.sections};
    }
    if (sql.includes('FROM templates')) {
      return state.manifest === null
        ? {rowCount: 0, rows: []}
        : {
            rowCount: 1,
            rows: [
              {
                label: state.templateLabel,
                manifest: state.manifest,
                manifest_hash: state.templateHash,
              },
            ],
          };
    }
    if (sql.includes('FROM document_assets')) {
      return {rowCount: state.assets.length, rows: state.assets};
    }
    if (sql.includes('FROM document_block_signoffs')) {
      return {rowCount: state.signoffs.length, rows: state.signoffs};
    }
    if (sql.includes('FROM document_status_events')) {
      return {rowCount: state.events.length, rows: state.events};
    }
    if (sql.includes('FROM document_block_lock_events')) {
      return {rowCount: 0, rows: []};
    }
    if (sql.includes('FROM comment_threads')) {
      return {rowCount: state.comments.length, rows: state.comments};
    }
    throw new Error(`Unexpected SQL in requirements test: ${sql}`);
  });
}

async function seedLive(blocks: LiveBlock[]): Promise<string> {
  const documentId = `doc-${randomUUID()}`;
  currentDocumentId = documentId;
  const connection = await hocuspocus.openDirectConnection(documentId, {
    user: ACTOR,
  });
  const document = connection.document;
  if (!document) {
    throw new Error(`Document not loaded: ${documentId}`);
  }
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);
  try {
    await connection.transact(() => {
      editor.update(() => buildDocument(blocks), {discrete: true});
    });
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
  return documentId;
}

async function editLive(documentId: string, edit: () => void): Promise<void> {
  const connection = await hocuspocus.openDirectConnection(documentId, {
    user: ACTOR,
  });
  const document = connection.document;
  if (!document) {
    throw new Error(`Document not loaded: ${documentId}`);
  }
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);
  try {
    await connection.transact(() => {
      editor.update(edit, {discrete: true});
    });
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
}

async function seedSectionedLive(): Promise<string> {
  const documentId = `doc-${randomUUID()}`;
  currentDocumentId = documentId;
  const connection = await hocuspocus.openDirectConnection(documentId, {
    user: ACTOR,
  });
  const document = connection.document;
  if (!document) {
    throw new Error(`Document not loaded: ${documentId}`);
  }
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);
  try {
    await connection.transact(() => {
      editor.update(() => buildSectionedDocument(), {discrete: true});
    });
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
  return documentId;
}

const REVIEWER: Actor = {color: '#db2777', id: 'user-reviewer', name: 'Rae'};
const AMINA: Actor = {color: '#be123c', id: 'user-amina', name: 'Amina'};

function claimsFor(
  role: AccessClaims['role'],
  actor: Actor,
  templateRoles?: AccessClaims['templateRoles'],
): AccessClaims {
  return {
    actor,
    bucket: 'acme',
    prefix: '',
    role,
    ...(templateRoles === undefined ? {} : {templateRoles}),
  };
}

function claimsWithCapabilities(
  capabilities: {write: boolean; review: boolean},
  actor: Actor,
): AccessClaims {
  const role: AccessClaims['role'] =
    capabilities.write && capabilities.review
      ? 'owner'
      : capabilities.review
        ? 'reviewer'
        : capabilities.write
          ? 'editor'
          : 'viewer';
  return claimsFor(role, actor);
}

const AUTHOR_CLAIMS = claimsFor('owner', ACTOR);
const VIEWER_CLAIMS = claimsFor('viewer', REVIEWER);
const REVIEWER_CLAIMS = claimsFor('reviewer', REVIEWER);
const COMMENTER_CLAIMS = claimsFor('commenter', REVIEWER);
const FINANCE_REVIEWER_CLAIMS = claimsFor('commenter', AMINA, {
  'sectioned-policy': ['finance-reviewer'],
});

async function project(
  documentId = currentDocumentId,
  capabilities?: {
    write: boolean;
    review: boolean;
  },
  actor: Actor = ACTOR,
) {
  const claims = claimsWithCapabilities(
    capabilities ?? {write: false, review: false},
    actor,
  );
  return getRequirements({
    documentId,
    hocuspocus,
    actor,
    claims,
  });
}

async function projectAs(
  claims: AccessClaims,
  documentId = currentDocumentId,
) {
  return getRequirements({
    documentId,
    hocuspocus,
    actor: claims.actor,
    claims,
  });
}

function digestMap(blocks: Array<{blockId: string; digest: string}>): Map<string, string> {
  return new Map(blocks.map((block) => [block.blockId, block.digest]));
}

beforeEach(() => {
  vi.clearAllMocks();
  hocuspocus = new Hocuspocus({quiet: true});
  resetState();
  installQueries();
});

afterEach(async () => {
  for (const document of [...hocuspocus.documents.values()]) {
    await hocuspocus.unloadDocument(document);
  }
});

describe('getRequirements', () => {
  it('groups blocks by section and derives section status', async () => {
    resetState(SECTIONED_MANIFEST, 2);
    await seedSectionedLive();
    const first = await projectAs(AUTHOR_CLAIMS);
    const budgetDigest = first.blocks.find(
      (block) => block.key === 'budget',
    )!.digest;
    state.signoffs = [signoff(SECTIONED_BLOCK_IDS.budget, budgetDigest)];

    const projection = await projectAs(FINANCE_REVIEWER_CLAIMS);

    expect(projection.sections.map((section) => section.key)).toEqual([
      'finance',
      'legal',
    ]);
    expect(projection.sections[0]).toMatchObject({
      key: 'finance',
      label: {en: 'Finance'},
      instructions: {en: 'Budget and assumptions.'},
      ordinal: 0,
      requiredMet: 2,
      requiredTotal: 2,
      status: 'in_review',
    });
    expect(projection.sections[1]).toMatchObject({
      key: 'legal',
      requiredMet: 1,
      requiredTotal: 1,
      status: 'draft',
    });
    // R13: section ordinal from document_sections, then block ordinal.
    expect(projection.blocks.map((block) => block.key)).toEqual([
      'budget',
      'assumptions',
      'jurisdiction',
    ]);
    expect(
      projection.blocks.find((block) => block.key === 'budget')?.sectionKey,
    ).toBe('finance');
    expect(projection.workflow).toEqual({
      id: 'flowdoc/single-review',
      state: projection.status,
      version: 1,
    });
    expect(projection.digestVersion).toBe(2);
  });

  it('derives draft, in_review, changes_requested, and approved sections', async () => {
    resetState(SECTIONED_MANIFEST, 2);
    await seedSectionedLive();
    const first = await projectAs(AUTHOR_CLAIMS);
    const budgetDigest = first.blocks.find(
      (block) => block.key === 'budget',
    )!.digest;
    const assumptionsDigest = first.blocks.find(
      (block) => block.key === 'assumptions',
    )!.digest;
    const financeStatus = async () =>
      (await projectAs(AUTHOR_CLAIMS)).sections.find(
        (section) => section.key === 'finance',
      )?.status;

    expect(await financeStatus()).toBe('draft');

    state.signoffs = [signoff(SECTIONED_BLOCK_IDS.budget, budgetDigest)];
    expect(await financeStatus()).toBe('in_review');

    state.signoffs = [
      signoff(
        SECTIONED_BLOCK_IDS.budget,
        budgetDigest,
        'changes_requested',
        'Revise the budget',
      ),
    ];
    expect(await financeStatus()).toBe('changes_requested');

    state.signoffs = [
      signoff(SECTIONED_BLOCK_IDS.budget, budgetDigest),
      signoff(SECTIONED_BLOCK_IDS.assumptions, assumptionsDigest),
    ];
    expect(await financeStatus()).toBe('approved');
  });

  it('computes per-section capabilities with the enforcement resolver', async () => {
    resetState(SECTIONED_MANIFEST, 2);
    await seedSectionedLive();

    const financeReviewer = await projectAs(FINANCE_REVIEWER_CLAIMS);
    expect(
      financeReviewer.sections.find((section) => section.key === 'finance')
        ?.capabilities,
    ).toEqual({comment: true, read: true, review: true, write: true});
    expect(
      financeReviewer.sections.find((section) => section.key === 'legal')
        ?.capabilities,
    ).toEqual({comment: true, read: true, review: false, write: false});

    // The author's review hints stay withheld even as an owner.
    const author = await projectAs(AUTHOR_CLAIMS);
    expect(
      author.sections.find((section) => section.key === 'finance')
        ?.capabilities,
    ).toEqual({comment: true, read: true, review: false, write: true});
  });

  it('exposes unlock rights and denial reasons per block', async () => {
    resetState(SECTIONED_MANIFEST, 2);
    await seedSectionedLive();

    const commenter = await projectAs(COMMENTER_CLAIMS);
    const clause = commenter.blocks.find(
      (block) => block.key === 'budget',
    )!;
    expect(clause).toMatchObject({
      canUnlock: false,
      locked: true,
      readonly: true,
    });
    expect(clause.allowedActions).not.toContain('unlock');
    expect(commenter.reasons.some((reason) => reason.code === 'UnlockDenied')).toBe(
      false,
    );

    const financeReviewer = await projectAs(FINANCE_REVIEWER_CLAIMS);
    const budget = financeReviewer.blocks.find(
      (block) => block.key === 'budget',
    )!;
    expect(budget).toMatchObject({canUnlock: true, locked: true});
    expect(budget.allowedActions).toContain('unlock');

    state.locked.set(SECTIONED_BLOCK_IDS.budget, false);
    const unlocked = (await projectAs(FINANCE_REVIEWER_CLAIMS)).blocks.find(
      (block) => block.key === 'budget',
    )!;
    expect(unlocked).toMatchObject({canUnlock: true, locked: false});
    expect(unlocked.allowedActions).toContain('lock');
    expect(unlocked.allowedActions).not.toContain('unlock');
  });

  it('scopes comment blocker management to the live section', async () => {
    resetState(SECTIONED_MANIFEST, 2);
    await seedSectionedLive();
    state.comments = [
      comment({block_id: SECTIONED_BLOCK_IDS.budget, id: 'thread-budget'}),
      comment({block_id: null, id: 'thread-document'}),
    ];

    const financeReviewer = await projectAs(FINANCE_REVIEWER_CLAIMS);
    expect(
      financeReviewer.comments.find(
        (thread) => thread.threadId === 'thread-budget',
      )?.canManageBlocking,
    ).toBe(true);
    expect(
      financeReviewer.comments.find(
        (thread) => thread.threadId === 'thread-document',
      )?.canManageBlocking,
    ).toBe(false);

    const reviewer = await projectAs(REVIEWER_CLAIMS);
    expect(
      reviewer.comments.every((thread) => thread.canManageBlocking),
    ).toBe(true);
  });

  it('returns document-level reasons for withheld review actions', async () => {
    resetState(SECTIONED_MANIFEST, 2);
    await seedSectionedLive();
    const first = await projectAs(AUTHOR_CLAIMS);
    state.events = [statusEvent('submit', first.manifestDigest)];

    const author = await projectAs(AUTHOR_CLAIMS);
    expect(author.status).toBe('submitted');
    expect(author.reasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({code: 'SelfApproval', target: 'document'}),
      ]),
    );

    const viewer = await projectAs(VIEWER_CLAIMS);
    expect(viewer.reasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({code: 'ReviewDenied', target: 'document'}),
      ]),
    );
  });

  it('keeps an empty section draft until the document is accepted', async () => {
    resetState(SECTIONED_MANIFEST, 2);
    await seedSectionedLive();
    state.sections.push({
      section_key: 'appendix',
      ordinal: 2,
      label: {en: 'Appendix'},
      instructions: null,
      lock_override_roles: null,
    });
    const first = await projectAs(AUTHOR_CLAIMS);
    const digestOf = (key: string): string =>
      first.blocks.find((block) => block.key === key)!.digest;
    state.signoffs = [
      signoff(SECTIONED_BLOCK_IDS.budget, digestOf('budget')),
      signoff(SECTIONED_BLOCK_IDS.assumptions, digestOf('assumptions')),
      signoff(SECTIONED_BLOCK_IDS.jurisdiction, digestOf('jurisdiction')),
    ];
    state.events = [statusEvent('submit', first.manifestDigest)];

    const submitted = await projectAs(AUTHOR_CLAIMS);
    expect(submitted.status).toBe('submitted');
    expect(
      submitted.sections.find((section) => section.key === 'appendix'),
    ).toMatchObject({requiredMet: 0, requiredTotal: 0, status: 'draft'});

    state.events.push(statusEvent('accept', first.manifestDigest));
    const accepted = await projectAs(AUTHOR_CLAIMS);
    expect(accepted.status).toBe('accepted');
    expect(
      accepted.sections.find((section) => section.key === 'appendix'),
    ).toMatchObject({requiredMet: 0, requiredTotal: 0, status: 'approved'});
  });

  it('counts required blocks as met when present and filled, without approvals', async () => {
    await seedLive(baseLiveBlocks());

    const projection = await project();

    expect(projection.template).toEqual({
      id: 'controlled-policy',
      version: '1.0.0',
      label: {en: 'Controlled policy', ar: 'سياسة مضبوطة'},
    });
    expect(projection.summary).toEqual({
      requiredTotal: 3,
      requiredMet: 3,
      requiredApproved: 0,
      blockingComments: 0,
      submissionMet: true,
    });
    expect(projection.status).toBe('ready');
    expect(projection.sections).toEqual([]);
    expect(projection.workflow).toEqual({
      id: 'flowdoc/single-review',
      state: 'ready',
      version: 1,
    });
    expect(projection.digestVersion).toBe(1);
    expect(projection.reasons).toEqual([]);
    expect(projection.checks.map((check) => [check.id, check.status])).toEqual([
      ['purpose_words', 'pass'],
      ['scope_filled', 'pass'],
      ['risks_rows', 'pass'],
      ['risks_cells', 'pass'],
    ]);
    expect(projection.blocks.map((block) => block.key)).toEqual([
      'purpose',
      'scope',
      'risks',
      'appendix',
    ]);
    expect(
      projection.blocks.filter((block) => block.required).map((block) => ({
        present: block.present,
        status: block.status,
        submissionMet: block.submissionMet,
        tracked: block.tracked,
        stale: block.stale,
      })),
    ).toEqual([
      {present: true, status: 'draft', submissionMet: true, tracked: true, stale: false},
      {present: true, status: 'draft', submissionMet: true, tracked: true, stale: false},
      {present: true, status: 'draft', submissionMet: true, tracked: true, stale: false},
    ]);
    expect(projection.blocks.at(-1)).toMatchObject({
      key: 'appendix',
      required: false,
      present: true,
      status: 'draft',
      tracked: true,
    });
  });

  it('fails requiredMet and submission when a required block is empty', async () => {
    await seedLive(baseLiveBlocks({scope: '   '}));

    const projection = await project();

    expect(projection.summary).toMatchObject({
      requiredTotal: 3,
      requiredMet: 2,
      submissionMet: false,
    });
    expect(projection.status).toBe('draft');
    expect(projection.checks.find((check) => check.id === 'scope_filled')).toMatchObject({
      status: 'fail',
      blockId: BLOCK_IDS.scope,
    });
    expect(
      projection.blocks.find((block) => block.key === 'scope'),
    ).toMatchObject({present: true, submissionMet: false});
  });

  it('counts only approvals whose digest matches the current content', async () => {
    await seedLive(baseLiveBlocks());
    const first = await project();
    const digests = digestMap(first.blocks);

    state.signoffs = [
      signoff(BLOCK_IDS.purpose, digests.get(BLOCK_IDS.purpose)!),
      signoff(BLOCK_IDS.scope, digests.get(BLOCK_IDS.scope)!),
      signoff(BLOCK_IDS.risks, digests.get(BLOCK_IDS.risks)!),
    ];

    const approved = await project();
    expect(approved.summary.requiredApproved).toBe(3);
    expect(
      approved.blocks
        .filter((block) => block.required)
        .map((block) => [block.status, block.stale]),
    ).toEqual([
      ['approved', false],
      ['approved', false],
      ['approved', false],
    ]);

    state.signoffs[1]!.content_digest = 'previous-content-digest';
    const stale = await project();

    expect(stale.summary.requiredApproved).toBe(2);
    expect(stale.summary.submissionMet).toBe(true);
    expect(stale.status).toBe('ready');
    expect(
      stale.blocks.find((block) => block.key === 'scope'),
    ).toMatchObject({status: 'stale', stale: true});
  });

  it('reports a current changes_requested decision', async () => {
    await seedLive(baseLiveBlocks());
    const first = await project();
    const digests = digestMap(first.blocks);

    state.signoffs = [
      signoff(
        BLOCK_IDS.scope,
        digests.get(BLOCK_IDS.scope)!,
        'changes_requested',
      ),
    ];

    const projection = await project();

    expect(projection.summary.requiredApproved).toBe(0);
    expect(
      projection.blocks.find((block) => block.key === 'scope'),
    ).toMatchObject({status: 'changes_requested', stale: false});
  });

  it('projects the latest reviewer reason and status event', async () => {
    await seedLive(baseLiveBlocks());
    const first = await project();
    const digests = digestMap(first.blocks);
    state.signoffs = [
      signoff(
        BLOCK_IDS.scope,
        digests.get(BLOCK_IDS.scope)!,
        'changes_requested',
        'Add the exception process.',
      ),
      signoff(
        BLOCK_IDS.risks,
        digests.get(BLOCK_IDS.risks)!,
        'approved',
        'Looks complete.',
      ),
    ];
    state.events = [
      statusEvent('submit', first.manifestDigest),
      statusEvent('return', first.manifestDigest, 'Please revise the scope.'),
    ];

    const projection = await project();

    expect(projection.latestSignoff).toEqual({
      blockId: BLOCK_IDS.risks,
      decision: 'approved',
      reason: 'Looks complete.',
      reviewerName: 'Rae',
      createdAt: expect.any(String),
    });
    expect(projection.latestStatusEvent).toEqual({
      event: 'return',
      reason: 'Please revise the scope.',
      actorName: 'Rae',
      createdAt: expect.any(String),
    });
    expect(projection.latestSignoff?.createdAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(projection.latestStatusEvent?.createdAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(
      projection.blocks.find((block) => block.blockId === BLOCK_IDS.scope)
        ?.latestSignoff,
    ).toMatchObject({
      decision: 'changes_requested',
      reason: 'Add the exception process.',
      reviewerName: 'Rae',
    });
  });

  it('includes untracked live blocks and changes the manifest digest', async () => {
    const trackedDocument = await seedLive(baseLiveBlocks());
    const tracked = await project(trackedDocument);

    const untrackedDocument = await seedLive(
      baseLiveBlocks({
        extra: [
          {
            id: BLOCK_IDS.extra,
            kind: 'paragraph',
            text: 'An untracked addition.',
          },
        ],
      }),
    );
    const untracked = await project(untrackedDocument);

    expect(tracked.blocks).toHaveLength(4);
    expect(untracked.blocks).toHaveLength(5);
    expect(untracked.blocks.at(-1)).toMatchObject({
      blockId: BLOCK_IDS.extra,
      key: null,
      required: false,
      tracked: false,
      present: true,
      status: 'draft',
      stale: false,
      submissionMet: true,
    });
    expect(untracked.blocks.at(-1)?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(untracked.summary.requiredTotal).toBe(3);
    expect(untracked.manifestDigest).not.toBe(tracked.manifestDigest);
    expect(untracked.manifestDigest).toBe(
      manifestDigest(
        'controlled-policy',
        '1.0.0',
        untracked.blocks
          .filter((block) => block.present)
          .map((block) => ({
            blockId: block.blockId,
            type: block.blockType,
            required: block.required,
            digest: block.digest,
          })),
      ),
    );
  });

  it('makes an open blocking comment fail submission', async () => {
    await seedLive(baseLiveBlocks());
    state.comments = [comment()];

    const blocked = await project();

    expect(blocked.summary).toMatchObject({
      submissionMet: false,
      blockingComments: 1,
    });
    expect(blocked.status).toBe('draft');
    expect(blocked.comments).toEqual([
      {
        threadId: state.comments[0]!.id,
        blockId: BLOCK_IDS.purpose,
        blocking: true,
        resolved: false,
        quote: 'Too vague',
        canManageBlocking: false,
      },
    ]);

    state.comments[0]!.resolved = true;
    const resolved = await project();

    expect(resolved.summary).toMatchObject({
      submissionMet: true,
      blockingComments: 0,
    });
    expect(resolved.status).toBe('ready');
  });

  it('leaves readiness untouched for a non-blocking comment', async () => {
    await seedLive(baseLiveBlocks());
    state.comments = [
      comment({blocking: false, quote: 'Could be clearer'}),
    ];

    const projection = await project();

    expect(projection.summary).toMatchObject({
      blockingComments: 0,
      submissionMet: true,
    });
    expect(projection.status).toBe('ready');
  });

  it('restores submitted readiness when a blocking thread is unblocked', async () => {
    await seedLive(baseLiveBlocks());
    const seeded = await project();
    state.events = [statusEvent('submit', seeded.manifestDigest)];
    state.comments = [comment({blocking: true})];

    const blocked = await project();
    expect(blocked.status).toBe('draft');
    expect(blocked.summary).toMatchObject({
      blockingComments: 1,
      submissionMet: false,
    });

    state.comments[0]!.blocking = false;
    const unblocked = await project();

    expect(unblocked.status).toBe('submitted');
    expect(unblocked.summary).toMatchObject({
      blockingComments: 0,
      submissionMet: true,
    });
  });

  it('does not restore accepted after the blocking thread is resolved', async () => {
    await seedLive(baseLiveBlocks());
    const seeded = await project();
    const digests = digestMap(seeded.blocks);
    state.signoffs = [
      signoff(BLOCK_IDS.purpose, digests.get(BLOCK_IDS.purpose)!),
      signoff(BLOCK_IDS.scope, digests.get(BLOCK_IDS.scope)!),
      signoff(BLOCK_IDS.risks, digests.get(BLOCK_IDS.risks)!),
    ];
    state.events = [
      statusEvent('submit', seeded.manifestDigest),
      statusEvent('accept', seeded.manifestDigest),
      statusEvent('reopen', seeded.manifestDigest, 'Blocker'),
    ];
    state.comments = [
      comment({blocking: true, resolved: true, quote: 'Resolved blocker'}),
    ];

    const projection = await project();

    expect(projection.summary).toMatchObject({
      blockingComments: 0,
      submissionMet: true,
    });
    // Resolving clears the readiness blocker but the reopen event is sticky.
    expect(projection.status).toBe('reopened');
  });

  it('marks missing required blocks present:false and offers restore', async () => {
    await seedLive(baseLiveBlocks({includeScope: false}));

    const projection = await project(currentDocumentId, {
      write: true,
      review: false,
    });

    expect(projection.summary).toMatchObject({
      requiredTotal: 3,
      requiredMet: 2,
      submissionMet: false,
    });
    expect(projection.status).toBe('draft');
    expect(
      projection.blocks.find((block) => block.key === 'scope'),
    ).toMatchObject({
      present: false,
      digest: '',
      status: 'draft',
      tracked: true,
      submissionMet: false,
      allowedActions: ['restore'],
    });
  });

  it('does not let advisory check failures affect submissionMet', async () => {
    resetState(
      baseManifest([
        {
          id: 'purpose_long',
          kind: 'block_min_words',
          block: 'purpose',
          min: 99,
          severity: 'advisory',
          message: 'Nice to have a long purpose.',
        },
      ]),
    );
    await seedLive(baseLiveBlocks());

    const projection = await project();

    expect(projection.checks[0]).toMatchObject({
      id: 'purpose_long',
      status: 'fail',
      severity: 'advisory',
    });
    expect(projection.summary.submissionMet).toBe(true);
    expect(projection.status).toBe('ready');
  });

  it('derives submitted, returned, accepted, and reopened statuses', async () => {
    await seedLive(baseLiveBlocks());
    const first = await project();
    const digest = first.manifestDigest;
    const digests = digestMap(first.blocks);

    state.events = [statusEvent('submit', digest)];
    const submitted = await project();
    expect(submitted.status).toBe('submitted');
    expect(submitted.summary.submissionMet).toBe(true);

    state.events = [statusEvent('submit', digest), statusEvent('return', digest, 'Needs work')];
    const returned = await project();
    expect(returned.status).toBe('returned');

    state.signoffs = [
      signoff(BLOCK_IDS.purpose, digests.get(BLOCK_IDS.purpose)!),
      signoff(BLOCK_IDS.scope, digests.get(BLOCK_IDS.scope)!),
      signoff(BLOCK_IDS.risks, digests.get(BLOCK_IDS.risks)!),
    ];
    state.events = [
      statusEvent('submit', digest),
      statusEvent('accept', digest),
    ];
    const accepted = await project();
    expect(accepted.status).toBe('accepted');
    expect(accepted.summary.requiredApproved).toBe(3);

    state.events = [
      statusEvent('submit', digest),
      statusEvent('accept', digest),
      statusEvent('reopen', digest, 'New evidence'),
    ];
    const reopened = await project();
    expect(reopened.status).toBe('reopened');
  });

  it('falls back to draft when the manifest digest changes after submit', async () => {
    const documentId = await seedLive(baseLiveBlocks());
    const first = await project();
    state.events = [statusEvent('submit', first.manifestDigest)];

    await editLive(documentId, () => {
      const root = $getRoot();
      for (const child of root.getChildren()) {
        if (
          $isElementNode(child) &&
          child.getTextContent() === 'This policy covers all staff.'
        ) {
          child.clear();
          child.append($createTextNode('Changed scope after submission.'));
        }
      }
    });

    const projection = await project();

    expect(projection.summary.submissionMet).toBe(true);
    expect(projection.status).toBe('draft');
  });

  it('offers submit from draft when an edit follows submission', async () => {
    const documentId = await seedLive(baseLiveBlocks());
    const first = await project();
    state.events = [statusEvent('submit', first.manifestDigest)];

    await editLive(documentId, () => {
      const root = $getRoot();
      for (const child of root.getChildren()) {
        if (
          $isElementNode(child) &&
          child.getTextContent() === 'This policy covers all staff.'
        ) {
          child.clear();
          child.append($createTextNode('Edited during review.'));
        }
      }
    });

    const writer = await project(documentId, {write: true, review: false});
    expect(writer.status).toBe('draft');
    expect(writer.summary.submissionMet).toBe(true);
    expect(writer.allowedActions).toEqual(['submit']);

    const reviewer = await project(
      documentId,
      {write: false, review: true},
      REVIEWER,
    );
    expect(reviewer.status).toBe('draft');
    expect(reviewer.allowedActions).toEqual([]);
  });

  it('offers submit from draft when an edit follows a return', async () => {
    const documentId = await seedLive(baseLiveBlocks());
    const first = await project();
    state.events = [
      statusEvent('submit', first.manifestDigest),
      statusEvent('return', first.manifestDigest, 'Needs work'),
    ];

    await editLive(documentId, () => {
      const root = $getRoot();
      for (const child of root.getChildren()) {
        if (
          $isElementNode(child) &&
          child.getTextContent() === 'This policy covers all staff.'
        ) {
          child.clear();
          child.append($createTextNode('Revised after return.'));
        }
      }
    });

    const writer = await project(documentId, {write: true, review: false});
    expect(writer.status).toBe('draft');
    expect(writer.summary.submissionMet).toBe(true);
    expect(writer.allowedActions).toEqual(['submit']);
  });

  it('reopens when the digest changes after acceptance', async () => {
    const documentId = await seedLive(baseLiveBlocks());
    const first = await project();
    const digests = digestMap(first.blocks);
    state.signoffs = [
      signoff(BLOCK_IDS.purpose, digests.get(BLOCK_IDS.purpose)!),
      signoff(BLOCK_IDS.scope, digests.get(BLOCK_IDS.scope)!),
      signoff(BLOCK_IDS.risks, digests.get(BLOCK_IDS.risks)!),
    ];
    state.events = [
      statusEvent('submit', first.manifestDigest),
      statusEvent('accept', first.manifestDigest),
    ];
    expect((await project()).status).toBe('accepted');

    await editLive(documentId, () => {
      const root = $getRoot();
      for (const child of root.getChildren()) {
        if (
          $isElementNode(child) &&
          child.getTextContent() === 'This policy covers all staff.'
        ) {
          child.clear();
          child.append($createTextNode('Edited after acceptance.'));
        }
      }
    });

    const projection = await project();
    expect(projection.status).toBe('reopened');
    expect(projection.summary.submissionMet).toBe(true);
    expect(projection.summary.requiredApproved).toBe(2);
    expect(state.document.acceptance_invalidated_at).not.toBeNull();

    // Undo/revert to the accepted bytes: the durable invalidation keeps the
    // document reopened until a reviewer accepts again.
    await editLive(documentId, () => {
      const root = $getRoot();
      for (const child of root.getChildren()) {
        if (
          $isElementNode(child) &&
          child.getTextContent() === 'Edited after acceptance.'
        ) {
          child.clear();
          child.append($createTextNode('This policy covers all staff.'));
        }
      }
    });

    const reverted = await project();
    expect(reverted.manifestDigest).toBe(first.manifestDigest);
    expect(reverted.status).toBe('reopened');
  });

  it('stays reopened until a new accept pins the new digest', async () => {
    const documentId = await seedLive(baseLiveBlocks());
    const first = await project();
    const digests = digestMap(first.blocks);
    state.signoffs = [
      signoff(BLOCK_IDS.purpose, digests.get(BLOCK_IDS.purpose)!),
      signoff(BLOCK_IDS.scope, digests.get(BLOCK_IDS.scope)!),
      signoff(BLOCK_IDS.risks, digests.get(BLOCK_IDS.risks)!),
    ];
    state.events = [
      statusEvent('submit', first.manifestDigest),
      statusEvent('accept', first.manifestDigest),
      statusEvent('reopen', first.manifestDigest),
    ];
    expect((await project()).status).toBe('reopened');

    const current = await project();
    state.events = [
      statusEvent('submit', first.manifestDigest),
      statusEvent('accept', first.manifestDigest),
      statusEvent('reopen', first.manifestDigest),
      statusEvent('accept', current.manifestDigest),
    ];

    expect((await project()).status).toBe('accepted');
  });

  it('returns the digest of the ordered live manifest', async () => {
    const documentId = await seedLive(baseLiveBlocks());
    const projection = await project();
    expect(projection.manifestDigest).toMatch(/^[a-f0-9]{64}$/);

    const live = projection.blocks
      .filter((block) => block.present)
      .map((block) => ({
        blockId: block.blockId,
        type: block.blockType,
        required: block.required,
        digest: block.digest,
      }));
    expect(projection.manifestDigest).toBe(
      manifestDigest('controlled-policy', '1.0.0', live),
    );
    expect(documentId).toBe(currentDocumentId);
  });

  it('projects allowed actions for the requesting actor', async () => {
    await seedLive(baseLiveBlocks());
    const first = await project();

    const writerOnReady = await project(currentDocumentId, {
      write: true,
      review: false,
    });
    expect(writerOnReady.allowedActions).toEqual(['submit']);
    expect(
      writerOnReady.blocks.find((block) => block.key === 'purpose')
        ?.allowedActions,
    ).toEqual(['open']);

    const digests = digestMap(first.blocks);
    state.signoffs = [
      signoff(BLOCK_IDS.purpose, digests.get(BLOCK_IDS.purpose)!),
      signoff(BLOCK_IDS.scope, digests.get(BLOCK_IDS.scope)!),
      signoff(BLOCK_IDS.risks, digests.get(BLOCK_IDS.risks)!),
    ];
    state.events = [statusEvent('submit', first.manifestDigest)];
    state.comments = [comment({blocking: false, resolved: false})];

    const reviewerOnSubmitted = await project(
      currentDocumentId,
      {
        write: true,
        review: true,
      },
      REVIEWER,
    );
    expect(reviewerOnSubmitted.status).toBe('submitted');
    expect(reviewerOnSubmitted.allowedActions).toEqual([
      'accept',
      'return',
    ]);
    expect(
      reviewerOnSubmitted.blocks.find((block) => block.key === 'scope')
        ?.allowedActions,
    ).toEqual(['open', 'approve', 'request_changes']);

    state.comments = [];
    state.events = [
      statusEvent('submit', first.manifestDigest),
      statusEvent('accept', first.manifestDigest),
    ];
    const reviewerOnAccepted = await project(
      currentDocumentId,
      {
        write: true,
        review: true,
      },
      REVIEWER,
    );
    expect(reviewerOnAccepted.status).toBe('accepted');
    expect(reviewerOnAccepted.allowedActions).toEqual(['reopen']);
    expect(
      reviewerOnAccepted.blocks.find((block) => block.key === 'purpose')
        ?.allowedActions,
    ).toEqual(['open']);
  });

  it('withholds review hints from the author who cannot self-approve', async () => {
    await seedLive(baseLiveBlocks());
    const first = await project();
    const digests = digestMap(first.blocks);
    state.signoffs = [
      signoff(BLOCK_IDS.purpose, digests.get(BLOCK_IDS.purpose)!),
      signoff(BLOCK_IDS.scope, digests.get(BLOCK_IDS.scope)!),
      signoff(BLOCK_IDS.risks, digests.get(BLOCK_IDS.risks)!),
    ];
    state.events = [statusEvent('submit', first.manifestDigest)];

    const author = await project(
      currentDocumentId,
      {write: true, review: true},
      ACTOR,
    );
    expect(author.status).toBe('submitted');
    expect(author.allowedActions).toEqual([]);
    expect(
      author.blocks.find((block) => block.key === 'scope')?.allowedActions,
    ).toEqual(['open']);

    const reviewer = await project(
      currentDocumentId,
      {write: false, review: true},
      REVIEWER,
    );
    expect(reviewer.allowedActions).toEqual(['accept', 'return']);
    expect(
      reviewer.blocks.find((block) => block.key === 'scope')?.allowedActions,
    ).toEqual(['open', 'approve', 'request_changes']);
  });

  it('reports blocking-comment management from the raw review capability', async () => {
    await seedLive(baseLiveBlocks());

    const authorOwner = await project(
      currentDocumentId,
      {write: true, review: true},
      ACTOR,
    );
    expect(authorOwner.canManageBlockingComments).toBe(true);
    // Self-approval hints stay withheld from the author.
    expect(authorOwner.allowedActions).toEqual(['submit']);

    const nonReviewer = await project(
      currentDocumentId,
      {write: true, review: false},
      REVIEWER,
    );
    expect(nonReviewer.canManageBlockingComments).toBe(false);

    const readOnly = await project(
      currentDocumentId,
      {write: false, review: false},
      REVIEWER,
    );
    expect(readOnly.canManageBlockingComments).toBe(false);
  });

  it('fails loudly when an image asset has no document_assets row', async () => {
    const assetId = '22222222-2222-4222-8222-222222222222';
    await seedLive(baseLiveBlocks({image: assetId}));

    await expect(project()).rejects.toThrow(
      `No SHA-256 hash supplied for asset ${assetId}`,
    );
  });

  it('supplies document asset hashes to the projection', async () => {
    const assetId = '22222222-2222-4222-8222-222222222222';
    const documentId = await seedLive(baseLiveBlocks({image: assetId}));
    state.assets = [{id: assetId, sha256: 'sha-asset-image'}];
    const first = await project(documentId);

    state.assets = [{id: assetId, sha256: 'sha-asset-changed'}];
    const changed = await project(documentId);

    expect(changed.manifestDigest).not.toBe(first.manifestDigest);
  });

  it('hashes live block order, not registry order', async () => {
    const blocks = baseLiveBlocks();
    const orderedDocument = await seedLive(blocks);
    const ordered = await project(orderedDocument);
    const reorderedDocument = await seedLive([
      blocks[3]!,
      blocks[2]!,
      blocks[1]!,
      blocks[0]!,
    ]);
    const reordered = await project(reorderedDocument);

    // Registry ordinals are unchanged; only the live order differs.
    expect(reordered.blocks.map((block) => block.key)).toEqual([
      'purpose',
      'scope',
      'risks',
      'appendix',
    ]);
    expect(reordered.manifestDigest).not.toBe(ordered.manifestDigest);
  });

  it('rejects a partial template identity instead of skipping checks', async () => {
    resetState(baseManifest(DEFAULT_CHECKS));
    state.document.template_version = null;
    await seedLive(baseLiveBlocks());

    await expect(project()).rejects.toThrow(
      /partial template identity/,
    );
  });

  it('returns a controlled 409 when the pinned template row is missing', async () => {
    resetState(baseManifest(DEFAULT_CHECKS));
    await seedLive(baseLiveBlocks());
    state.manifest = null;

    await expect(project()).rejects.toMatchObject({
      status: 409,
      code: 'TemplateUnavailable',
    });
  });

  it('reports no requirements or actions for an untemplated document', async () => {
    resetState(null);
    await seedLive(baseLiveBlocks());

    const projection = await project(currentDocumentId, {
      write: true,
      review: true,
    });

    expect(projection.template).toBeNull();
    expect(projection.status).toBe('draft');
    expect(projection.sections).toEqual([]);
    expect(projection.workflow).toBeNull();
    expect(projection.digestVersion).toBe(1);
    expect(projection.reasons).toEqual([]);
    expect(projection.summary).toEqual({
      requiredTotal: 0,
      requiredMet: 0,
      requiredApproved: 0,
      blockingComments: 0,
      submissionMet: false,
    });
    expect(projection.checks).toEqual([]);
    expect(projection.allowedActions).toEqual([]);
    expect(projection.blocks).toEqual([]);
    expect(projection.latestSignoff).toBeNull();
    expect(projection.latestStatusEvent).toBeNull();
  });

  it('offers submit after return and allows re-entering review', async () => {
    await seedLive(baseLiveBlocks());
    const first = await project();
    state.events = [
      statusEvent('submit', first.manifestDigest),
      statusEvent('return', first.manifestDigest, 'Needs work'),
    ];

    const returned = await project(currentDocumentId, {
      write: true,
      review: false,
    });
    expect(returned.status).toBe('returned');
    expect(returned.allowedActions).toEqual(['submit']);

    state.events.push(statusEvent('submit', first.manifestDigest));
    const resubmitted = await project(currentDocumentId, {
      write: true,
      review: false,
    });
    expect(resubmitted.status).toBe('submitted');
  });

  it('lets a reopened document submit again and be accepted', async () => {
    await seedLive(baseLiveBlocks());
    const first = await project();
    const digests = digestMap(first.blocks);
    state.signoffs = [
      signoff(BLOCK_IDS.purpose, digests.get(BLOCK_IDS.purpose)!),
      signoff(BLOCK_IDS.scope, digests.get(BLOCK_IDS.scope)!),
      signoff(BLOCK_IDS.risks, digests.get(BLOCK_IDS.risks)!),
    ];
    state.events = [
      statusEvent('submit', first.manifestDigest),
      statusEvent('accept', first.manifestDigest),
      statusEvent('reopen', first.manifestDigest),
    ];

    const reopened = await project(currentDocumentId, {
      write: true,
      review: true,
    });
    expect(reopened.status).toBe('reopened');
    expect(reopened.allowedActions).toEqual(['submit']);

    state.events.push(statusEvent('submit', first.manifestDigest));
    const submitted = await project(
      currentDocumentId,
      {
        write: true,
        review: true,
      },
      REVIEWER,
    );
    expect(submitted.status).toBe('submitted');
    expect(submitted.allowedActions).toEqual(['accept', 'return']);

    state.events.push(statusEvent('accept', first.manifestDigest));
    const accepted = await project(currentDocumentId, {
      write: true,
      review: true,
    });
    expect(accepted.status).toBe('accepted');
    expect(accepted.summary.requiredApproved).toBe(3);
  });
});

describe('deriveDocumentStatus', () => {
  const digest = 'a'.repeat(64);

  function derive(events: StatusEvent[]) {
    return deriveDocumentStatus({
      manifestDigest: digest,
      requiredMet: true,
      submissionMet: true,
      acceptanceMet: true,
      events,
    });
  }

  it('keeps reopened ahead of a later return event', () => {
    const events = [
      statusEventFixture('accept', digest),
      statusEventFixture('reopen', digest),
      statusEventFixture('return', digest),
    ];

    expect(derive(events)).toBe('reopened');
    expect(derive(events.slice(0, 1).concat(events[2]!))).toBe('returned');
  });

  it('restarts review on a submit after the reopen point', () => {
    const events = [
      statusEventFixture('accept', digest),
      statusEventFixture('reopen', digest),
      statusEventFixture('submit', digest),
    ];

    expect(derive(events)).toBe('submitted');
  });

  it('keeps a durable invalidation ahead of a matching accept', () => {
    const events = [
      statusEventFixture('submit', digest),
      statusEventFixture('accept', digest),
    ];

    expect(
      deriveDocumentStatus({
        manifestDigest: digest,
        requiredMet: true,
        submissionMet: true,
        acceptanceMet: true,
        events,
        acceptanceInvalidatedAt: '2026-12-06T10:00:01.000Z',
      }),
    ).toBe('reopened');

    expect(
      deriveDocumentStatus({
        manifestDigest: digest,
        requiredMet: true,
        submissionMet: true,
        acceptanceMet: true,
        events: [...events, statusEventFixture('submit', digest)],
        acceptanceInvalidatedAt: '2026-12-06T10:00:01.000Z',
      }),
    ).toBe('submitted');
  });
});
