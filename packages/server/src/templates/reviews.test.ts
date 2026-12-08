import {randomUUID} from 'node:crypto';

import {Hocuspocus} from '@hocuspocus/server';
import {blockIdState} from '@lexical/extension';
import {
  $createListItemNode,
  $createListNode,
} from '@lexical/list';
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
import {getRequirements} from './requirements.js';
import {$createSectionNode} from '../section-node.js';
import {
  acceptDocument,
  recordBlockDecision,
  reopenDocument,
  returnDocument,
  setReviewHocuspocus,
  submitDocument,
} from './reviews.js';
import {assertTransition, SINGLE_REVIEW_WORKFLOW} from './workflow.js';
import type {
  Signoff,
  StatusEvent,
  TemplateBlockInstance,
  TemplateCheck,
  DocumentTemplateManifest,
  WorkflowDefinition,
} from './types.js';

const mocks = vi.hoisted(() => ({
  clientQuery: vi.fn(),
  connect: vi.fn(),
  // The base check's stored-state read (no persisted state in these suites).
  lockQuery: vi.fn(async () => ({rowCount: 0, rows: []})),
  query: vi.fn(),
  release: vi.fn(),
}));

vi.mock('../db-pool.js', () => ({
  pool: {
    connect: mocks.connect,
    query: mocks.query,
  },
}));

// These suites pin the review SQL/transaction shape. The cross-instance agent
// lock is exercised in markdown-lock.test.ts and the integration harnesses;
// here it would only add a second checkout to the transaction-count
// assertions, so hand the callback the same fake client without a connect.
vi.mock('../document-locks.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../document-locks.js')>();
  return {
    ...actual,
    withAgentDocumentLock: <T>(
      _documentId: string,
      fn: (client: unknown) => Promise<T>,
    ): Promise<T> => fn({query: mocks.lockQuery, release: mocks.release}),
  };
});

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const AUTHOR: Actor = {color: '#2563eb', id: 'user-author', name: 'Ada'};
const REVIEWER: Actor = {color: '#db2777', id: 'user-reviewer', name: 'Rae'};
const AMINA: Actor = {color: '#be123c', id: 'user-amina', name: 'Amina'};

const AUTHOR_CLAIMS: AccessClaims = {
  actor: AUTHOR,
  bucket: 'acme',
  prefix: '',
  role: 'editor',
  templateRoles: {'controlled-policy': ['policy-author']},
};

const REVIEWER_CLAIMS: AccessClaims = {
  actor: REVIEWER,
  bucket: 'acme',
  prefix: '',
  role: 'reviewer',
  templateRoles: {'controlled-policy': ['policy-reviewer']},
};

const FINANCE_REVIEWER_CLAIMS: AccessClaims = {
  actor: AMINA,
  bucket: 'acme',
  prefix: '',
  role: 'commenter',
  templateRoles: {'controlled-policy': ['finance-reviewer']},
};

const BLOCK_IDS = {
  purpose: 'block-purpose',
  scope: 'block-scope',
  risks: 'block-risks',
  appendix: 'block-appendix',
  budget: 'block-budget',
  jurisdiction: 'block-jurisdiction',
} as const;

function baseManifest(checks: TemplateCheck[] = []): DocumentTemplateManifest {
  return {
    schema: 1,
    id: 'controlled-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy'},
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {
        key: 'purpose',
        type: 'heading',
        level: 1,
        label: {en: 'Purpose'},
        required: true,
        instructions: {en: 'State the purpose.'},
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
        instructions: {en: 'List the risks.'},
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

const CHECKS: TemplateCheck[] = [
  {
    id: 'scope_filled',
    kind: 'block_filled',
    block: 'scope',
    message: 'The scope is empty.',
  },
];

const SECTIONED_MANIFEST = {
  schema: 2,
  id: 'controlled-policy',
  version: '2.0.0',
  defaultLocale: 'en',
  label: {en: 'Controlled policy'},
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [
    {key: 'finance', label: {en: 'Finance'}},
    {key: 'legal', label: {en: 'Legal'}},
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
      type: 'paragraph',
      required: true,
      readonly: true,
      label: {en: 'Budget'},
      instructions: {en: 'State the budget.'},
      initialText: {en: 'Budget.'},
    },
    {
      key: 'jurisdiction',
      section: 'legal',
      type: 'paragraph',
      required: true,
      label: {en: 'Jurisdiction'},
      instructions: {en: 'State the governing law.'},
      initialText: {en: 'Governing law.'},
    },
  ],
  checks: [],
} as unknown as DocumentTemplateManifest;

type LiveBlock =
  | {id: string; kind: 'heading'; text: string}
  | {id: string; kind: 'paragraph'; text: string}
  | {id: string; kind: 'list'; items: string[]}
  | {id: string; kind: 'table'; columns: string[]; rows: string[][]};

function liveBlocks(overrides: {
  scope?: string;
  includeScope?: boolean;
  extra?: LiveBlock[];
  tableRows?: string[][];
} = {}): LiveBlock[] {
  const blocks: LiveBlock[] = [
    {id: BLOCK_IDS.purpose, kind: 'heading', text: 'Controlled policy'},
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
  blocks.push({
    id: BLOCK_IDS.appendix,
    kind: 'paragraph',
    text: 'Optional supporting notes.',
  });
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
  const sectionOrdinals = new Map<string, number>();
  return manifest.blocks.map((block) => {
    const sectionKey = block.section ?? null;
    const ordinal =
      manifest.schema === 2 && sectionKey !== null
        ? (sectionOrdinals.get(sectionKey) ?? 0)
        : manifest.blocks.indexOf(block);
    if (manifest.schema === 2 && sectionKey !== null) {
      sectionOrdinals.set(sectionKey, ordinal + 1);
    }
    return {
      blockId: ids[block.key] ?? `block-${block.key}`,
      positionKey: block.key,
      blockType: block.type,
      ordinal,
      required: block.required,
      label: block.label,
      instructions: block.instructions ?? null,
      sectionKey,
      readonly: block.readonly ?? false,
    };
  });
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
    }
  }
}

function buildSectionedDocument(): void {
  $getRoot().clear();

  const finance = $createSectionNode({sectionKey: 'finance', label: 'Finance'});
  const budget = $createParagraphNode().append(
    $createTextNode('Budget 120000.'),
  );
  $setState(budget, blockIdState, BLOCK_IDS.budget);
  finance.append(budget);
  $getRoot().append(finance);

  const legal = $createSectionNode({sectionKey: 'legal', label: 'Legal'});
  const jurisdiction = $createParagraphNode().append(
    $createTextNode('Governing law.'),
  );
  $setState(jurisdiction, blockIdState, BLOCK_IDS.jurisdiction);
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
  from_state: string | null;
  to_state: string | null;
  transition_id: string | null;
  workflow_id: string | null;
  workflow_version: number | null;
  guard_results: Record<string, boolean> | null;
  decision_context: Record<string, unknown> | null;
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

type LockEventRow = {
  block_id: string;
  action: 'unlock' | 'lock';
  actor_id: string;
  actor_name: string;
  reason: string | null;
  created_at: Date;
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
  templateHash: string;
  instances: TemplateBlockInstance[];
  sections: SectionRow[];
  locked: Map<string, boolean>;
  lockEvents: LockEventRow[];
  signoffs: SignoffRow[];
  events: EventRow[];
  comments: CommentRow[];
};

let state: DbState;
let hocuspocus: Hocuspocus;
let currentDocumentId: string;
let sequence: number;

function resetState(
  manifest: DocumentTemplateManifest | null = baseManifest(CHECKS),
  digestVersion = 1,
) {
  sequence = 0;
  const instances = manifest === null ? [] : blockInstances(manifest);
  state = {
    document: {
      template_id: manifest?.id ?? null,
      template_version: manifest?.version ?? null,
      created_by: AUTHOR.id,
      acceptance_invalidated_at: null,
      digest_version: digestVersion,
      workflow_id: manifest?.workflow?.id ?? null,
      workflow_version: manifest?.workflow?.version ?? null,
    },
    manifest,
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
    lockEvents: [],
    signoffs: [],
    events: [],
    comments: [],
  };
}

function stamp(): Date {
  sequence += 1;
  return new Date(Date.UTC(2026, 11, 6, 10, 0, sequence));
}

function signoffRow(
  blockId: string,
  contentDigest: string,
  decision: 'approved' | 'changes_requested' = 'approved',
): SignoffRow {
  return {
    id: `signoff-${sequence + 1}`,
    document_id: currentDocumentId,
    block_id: blockId,
    stage: 'approval',
    decision,
    reviewer_id: REVIEWER.id,
    reviewer_name: REVIEWER.name,
    content_digest: contentDigest,
    template_version: state.manifest?.version ?? '1.0.0',
    reason: null,
    created_at: stamp(),
  };
}

function eventRow(
  event: EventRow['event'],
  digest: string,
  reason: string | null = null,
): EventRow {
  return {
    id: `event-${sequence + 1}`,
    document_id: currentDocumentId,
    event,
    actor_id: event === 'submit' ? AUTHOR.id : REVIEWER.id,
    actor_name: event === 'submit' ? AUTHOR.name : REVIEWER.name,
    reason,
    manifest_digest: digest,
    snapshot: null,
    from_state: null,
    to_state: null,
    transition_id: null,
    workflow_id: null,
    workflow_version: null,
    guard_results: null,
    decision_context: null,
    created_at: stamp(),
  };
}

function parseSnapshot(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === 'string'
    ? (JSON.parse(value) as Record<string, unknown>)
    : (value as Record<string, unknown>);
}

function installQueries(): void {
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/gu, ' ').trim();
    // withLiveDocument takes the Postgres agent lock around every call.
    // The live-document base check reads the stored state through the
    // agent-lock client. These suites have no persisted state.
    if (text.includes('document_keys')) {
      return {rowCount: 0, rows: []};
    }
    if (text.includes('pg_try_advisory_lock')) {
      return {rowCount: 1, rows: [{locked: true}]};
    }
    if (text.includes('pg_advisory_unlock')) {
      return {rowCount: 1, rows: [{pg_advisory_unlock: true}]};
    }


    if (
      text === 'BEGIN' ||
      text.startsWith('BEGIN ') ||
      text === 'COMMIT' ||
      text === 'ROLLBACK'
    ) {
      return {rowCount: 0, rows: []};
    }

    if (text.startsWith('INSERT INTO document_block_signoffs')) {
      const [
        id,
        documentId,
        blockId,
        decision,
        reviewerId,
        reviewerName,
        contentDigest,
        templateVersion,
        reason,
      ] = params as [
        string,
        string,
        string,
        'approved' | 'changes_requested',
        string,
        string,
        string,
        string,
        string | null,
      ];
      const row: SignoffRow = {
        id,
        document_id: documentId,
        block_id: blockId,
        stage: 'approval',
        decision,
        reviewer_id: reviewerId,
        reviewer_name: reviewerName,
        content_digest: contentDigest,
        template_version: templateVersion,
        reason,
        created_at: stamp(),
      };
      state.signoffs.push(row);
      return {rowCount: 1, rows: [row]};
    }

    if (text.startsWith('INSERT INTO document_status_events')) {
      const [
        id,
        documentId,
        event,
        actorId,
        actorName,
        reason,
        digest,
        snapshot,
        fromState,
        toState,
        transitionId,
        workflowId,
        workflowVersion,
        guardResults,
        decisionContext,
      ] = params as [
        string,
        string,
        EventRow['event'],
        string,
        string,
        string | null,
        string,
        unknown,
        string | null,
        string | null,
        string | null,
        string | null,
        number | null,
        unknown,
        unknown,
      ];
      const row: EventRow = {
        id,
        document_id: documentId,
        event,
        actor_id: actorId,
        actor_name: actorName,
        reason,
        manifest_digest: digest,
        snapshot: parseSnapshot(snapshot),
        from_state: fromState,
        to_state: toState,
        transition_id: transitionId,
        workflow_id: workflowId,
        workflow_version: workflowVersion,
        guard_results: parseSnapshot(guardResults) as Record<
          string,
          boolean
        > | null,
        decision_context: parseSnapshot(decisionContext),
        created_at: stamp(),
      };
      state.events.push(row);
      return {rowCount: 1, rows: [row]};
    }

    if (text.startsWith('UPDATE documents')) {
      state.document.acceptance_invalidated_at = text.includes('NULL')
        ? null
        : new Date(Date.UTC(2026, 11, 6, 11, 0, 0));
      return {
        rowCount: 1,
        rows: [
          {acceptance_invalidated_at: state.document.acceptance_invalidated_at},
        ],
      };
    }
    if (text.includes('FROM documents')) {
      return {rowCount: 1, rows: [state.document]};
    }
    if (text.includes('FROM document_blocks')) {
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
    if (text.includes('FROM document_sections')) {
      return {rowCount: state.sections.length, rows: state.sections};
    }
    if (text.includes('FROM document_block_lock_events')) {
      return {rowCount: state.lockEvents.length, rows: state.lockEvents};
    }
    if (text.includes('FROM templates')) {
      return state.manifest === null
        ? {rowCount: 0, rows: []}
        : {
            rowCount: 1,
            rows: [
              {
                label: state.manifest.label,
                manifest: state.manifest,
                manifest_hash: state.templateHash,
              },
            ],
          };
    }
    if (text.includes('FROM document_assets')) {
      return {rowCount: 0, rows: []};
    }
    if (text.includes('FROM document_block_signoffs')) {
      return {rowCount: state.signoffs.length, rows: state.signoffs};
    }
    if (text.includes('FROM document_status_events')) {
      return {rowCount: state.events.length, rows: state.events};
    }
    if (text.includes('FROM comment_threads')) {
      return {rowCount: state.comments.length, rows: state.comments};
    }
    throw new Error(`Unexpected SQL in reviews test: ${sql}`);
  };

  mocks.query.mockImplementation(query);
  mocks.clientQuery.mockImplementation(query);
  mocks.connect.mockImplementation(async () => ({
    query: mocks.clientQuery,
    release: mocks.release,
  }));
}

function expectDocumentLock(): void {
  const sql = mocks.clientQuery.mock.calls.map(([query]) => String(query));
  expect(
    sql.some(
      (query) =>
        query.includes('FROM documents') && query.includes('FOR UPDATE'),
    ),
  ).toBe(true);
}

async function seedLive(blocks: LiveBlock[]): Promise<string> {
  const documentId = `doc-${randomUUID()}`;
  currentDocumentId = documentId;
  const connection = await hocuspocus.openDirectConnection(documentId, {
    user: AUTHOR,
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

async function seedSectioned(): Promise<Seeded> {
  resetState(SECTIONED_MANIFEST, 2);
  const documentId = `doc-${randomUUID()}`;
  currentDocumentId = documentId;
  const connection = await hocuspocus.openDirectConnection(documentId, {
    user: AUTHOR,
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

  const projection = await project();
  return {
    digest: projection.manifestDigest,
    blockDigests: new Map(
      projection.blocks.map((block) => [block.blockId, block.digest]),
    ),
  };
}

async function project() {
  return getRequirements({
    documentId: currentDocumentId,
    hocuspocus,
    actor: REVIEWER,
    claims: REVIEWER_CLAIMS,
  });
}

async function projectAsAuthor() {
  return getRequirements({
    documentId: currentDocumentId,
    hocuspocus,
    actor: AUTHOR,
    claims: AUTHOR_CLAIMS,
  });
}

async function editScope(documentId: string, text: string): Promise<void> {
  const connection = await hocuspocus.openDirectConnection(documentId, {
    user: AUTHOR,
  });
  const document = connection.document;
  if (!document) {
    throw new Error(`Document not loaded: ${documentId}`);
  }
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);
  try {
    await connection.transact(() => {
      editor.update(
        () => {
          for (const child of $getRoot().getChildren()) {
            if (
              $isElementNode(child) &&
              child.getTextContent() === 'This policy covers all staff.'
            ) {
              child.clear();
              child.append($createTextNode(text));
            }
          }
        },
        {discrete: true},
      );
    });
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
}

type Seeded = {
  digest: string;
  blockDigests: Map<string, string>;
};

async function seedReady(): Promise<Seeded> {
  await seedLive(liveBlocks());
  const projection = await project();
  return {
    digest: projection.manifestDigest,
    blockDigests: new Map(
      projection.blocks.map((block) => [block.blockId, block.digest]),
    ),
  };
}

function approveAll(blockDigests: Map<string, string>): void {
  state.signoffs = [
    signoffRow(BLOCK_IDS.purpose, blockDigests.get(BLOCK_IDS.purpose)!),
    signoffRow(BLOCK_IDS.scope, blockDigests.get(BLOCK_IDS.scope)!),
    signoffRow(BLOCK_IDS.risks, blockDigests.get(BLOCK_IDS.risks)!),
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  hocuspocus = new Hocuspocus({quiet: true});
  setReviewHocuspocus(hocuspocus);
  resetState();
  installQueries();
});

afterEach(async () => {
  for (const document of [...hocuspocus.documents.values()]) {
    await hocuspocus.unloadDocument(document);
  }
});

describe('recordBlockDecision', () => {
  it('records an approval after submission with the server digest', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];
    mocks.query.mockClear();

    const signoff = await recordBlockDecision({
      documentId: currentDocumentId,
      blockId: BLOCK_IDS.scope,
      decision: 'approved',
      expectedDigest: seeded.blockDigests.get(BLOCK_IDS.scope)!,
      actor: REVIEWER,
      claims: REVIEWER_CLAIMS,
      reason: 'Looks right',
    });

    expect(signoff).toMatchObject({
      documentId: currentDocumentId,
      blockId: BLOCK_IDS.scope,
      stage: 'approval',
      decision: 'approved',
      reviewerId: REVIEWER.id,
      reviewerName: REVIEWER.name,
      contentDigest: seeded.blockDigests.get(BLOCK_IDS.scope),
      templateVersion: '1.0.0',
      reason: 'Looks right',
    });
    expect(signoff.id).not.toBe('');
    expect(state.signoffs).toHaveLength(1);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    // The live projection is loaded from the pool before the client is
    // checked out; no transaction statement runs on the pool.
    expect(mocks.query).toHaveBeenCalledTimes(2);
    const pooledSql = mocks.query.mock.calls.map(([sql]) => String(sql));
    expect(pooledSql.every((sql) => sql.includes('SELECT'))).toBe(true);
    expect(
      mocks.query.mock.invocationCallOrder.every(
        (order) => order < mocks.connect.mock.invocationCallOrder[0]!,
      ),
    ).toBe(true);
    const clientSql = mocks.clientQuery.mock.calls.map(([sql]) => String(sql));
    expect(clientSql.some((sql) => sql.includes('FOR UPDATE'))).toBe(true);
    expect(clientSql.at(-1)).toContain('COMMIT');
  });

  it('scopes block approval to the live section', async () => {
    const seeded = await seedSectioned();
    state.events = [eventRow('submit', seeded.digest)];

    const signoff = await recordBlockDecision({
      documentId: currentDocumentId,
      blockId: BLOCK_IDS.budget,
      decision: 'approved',
      expectedDigest: seeded.blockDigests.get(BLOCK_IDS.budget)!,
      actor: AMINA,
      claims: FINANCE_REVIEWER_CLAIMS,
    });
    expect(signoff).toMatchObject({
      blockId: BLOCK_IDS.budget,
      decision: 'approved',
      reviewerId: AMINA.id,
    });

    await expect(
      recordBlockDecision({
        documentId: currentDocumentId,
        blockId: BLOCK_IDS.jurisdiction,
        decision: 'approved',
        expectedDigest: seeded.blockDigests.get(BLOCK_IDS.jurisdiction)!,
        actor: AMINA,
        claims: FINANCE_REVIEWER_CLAIMS,
      }),
    ).rejects.toMatchObject({status: 403, code: 'ReviewDenied'});
    expect(state.signoffs).toHaveLength(1);
  });

  it('still rejects the author in a section they review', async () => {
    const seeded = await seedSectioned();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      recordBlockDecision({
        documentId: currentDocumentId,
        blockId: BLOCK_IDS.budget,
        decision: 'approved',
        expectedDigest: seeded.blockDigests.get(BLOCK_IDS.budget)!,
        actor: AUTHOR,
        claims: {
          ...FINANCE_REVIEWER_CLAIMS,
          actor: AUTHOR,
          role: 'owner',
        },
      }),
    ).rejects.toMatchObject({status: 403, code: 'SelfApproval'});
    expect(state.signoffs).toHaveLength(0);
  });

  it('rejects approval before submission with 409 NotSubmitted', async () => {
    const seeded = await seedReady();

    await expect(
      recordBlockDecision({
        documentId: currentDocumentId,
        blockId: BLOCK_IDS.scope,
        decision: 'approved',
        expectedDigest: seeded.blockDigests.get(BLOCK_IDS.scope)!,
        actor: REVIEWER,
        claims: REVIEWER_CLAIMS,
      }),
    ).rejects.toMatchObject({status: 409, code: 'NotSubmitted'});
    expect(state.signoffs).toHaveLength(0);
  });

  it('rejects the author with 403 SelfApproval and writes nothing', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      recordBlockDecision({
        documentId: currentDocumentId,
        blockId: BLOCK_IDS.scope,
        decision: 'approved',
        expectedDigest: seeded.blockDigests.get(BLOCK_IDS.scope)!,
        actor: AUTHOR,
        claims: AUTHOR_CLAIMS,
      }),
    ).rejects.toMatchObject({status: 403, code: 'SelfApproval'});
    expect(state.signoffs).toHaveLength(0);
  });

  it('rejects a stale expectedDigest with 409 BlockChanged and writes nothing', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      recordBlockDecision({
        documentId: currentDocumentId,
        blockId: BLOCK_IDS.scope,
        decision: 'approved',
        expectedDigest: 'f'.repeat(64),
        actor: REVIEWER,
        claims: REVIEWER_CLAIMS,
      }),
    ).rejects.toMatchObject({status: 409, code: 'BlockChanged'});
    expect(state.signoffs).toHaveLength(0);
  });

  it('requires a reason to request changes', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      recordBlockDecision({
        documentId: currentDocumentId,
        blockId: BLOCK_IDS.scope,
        decision: 'changes_requested',
        expectedDigest: seeded.blockDigests.get(BLOCK_IDS.scope)!,
        actor: REVIEWER,
        claims: REVIEWER_CLAIMS,
        reason: '   ',
      }),
    ).rejects.toMatchObject({status: 422, code: 'ReasonRequired'});
    expect(state.signoffs).toHaveLength(0);
  });

  it('keeps history and lets the latest sign-off win', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];
    const digest = seeded.blockDigests.get(BLOCK_IDS.scope)!;

    await recordBlockDecision({
      documentId: currentDocumentId,
      blockId: BLOCK_IDS.scope,
      decision: 'approved',
      expectedDigest: digest,
      actor: REVIEWER,
      claims: REVIEWER_CLAIMS,
    });
    await recordBlockDecision({
      documentId: currentDocumentId,
      blockId: BLOCK_IDS.scope,
      decision: 'changes_requested',
      expectedDigest: digest,
      actor: REVIEWER,
      claims: REVIEWER_CLAIMS,
      reason: 'Tighten the scope',
    });

    expect(state.signoffs).toHaveLength(2);
    const projection = await project();
    expect(
      projection.blocks.find((block) => block.blockId === BLOCK_IDS.scope),
    ).toMatchObject({status: 'changes_requested', stale: false});
  });

  it('rejects approving a live block that is not tracked by the template', async () => {
    const documentId = await seedLive(
      liveBlocks({
        extra: [
          {id: 'block-untracked', kind: 'paragraph', text: 'Loose content'},
        ],
      }),
    );
    const projection = await project();
    state.events = [eventRow('submit', projection.manifestDigest)];

    await expect(
      recordBlockDecision({
        documentId,
        blockId: 'block-untracked',
        decision: 'approved',
        expectedDigest: 'a'.repeat(64),
        actor: REVIEWER,
        claims: REVIEWER_CLAIMS,
      }),
    ).rejects.toMatchObject({status: 404, code: 'BlockNotFound'});
    expect(state.signoffs).toHaveLength(0);
  });

  it('rejects an unknown decision at the service boundary with 422', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      recordBlockDecision({
        documentId: currentDocumentId,
        blockId: BLOCK_IDS.scope,
        decision: 'looks-good' as never,
        expectedDigest: seeded.blockDigests.get(BLOCK_IDS.scope)!,
        actor: REVIEWER,
        claims: REVIEWER_CLAIMS,
      }),
    ).rejects.toMatchObject({status: 422, code: 'InvalidDecision'});
    expect(state.signoffs).toHaveLength(0);
  });
});

describe('submitDocument', () => {
  it('records a submit event with the computed digest', async () => {
    const seeded = await seedReady();

    const event = await submitDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: AUTHOR,
    });

    expect(event).toMatchObject({
      documentId: currentDocumentId,
      event: 'submit',
      actorId: AUTHOR.id,
      actorName: AUTHOR.name,
      manifestDigest: seeded.digest,
      snapshot: null,
    });
    expect(state.events).toHaveLength(1);
    expectDocumentLock();
  });

  it('records transition metadata, guards, and a sanitized decision context', async () => {
    const seeded = await seedReady();

    const event = await submitDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: AUTHOR,
      claims: AUTHOR_CLAIMS,
    });

    expect(event).toMatchObject({
      event: 'submit',
      fromState: 'ready',
      toState: 'submitted',
      transitionId: 'submit',
      workflowId: 'flowdoc/single-review',
      workflowVersion: 1,
    });
    expect(event.guardResults).toEqual({
      manifestDigest: true,
      submissionMet: true,
    });
    expect(event.decisionContext).toEqual({
      templateId: 'controlled-policy',
      templateVersion: '1.0.0',
      workflowId: 'flowdoc/single-review',
      workflowVersion: 1,
      digestVersion: 1,
      actorRoles: {base: 'editor', named: ['policy-author']},
    });
    // The stored row carries the same evidence as the returned projection.
    expect(state.events.at(-1)).toMatchObject({
      from_state: 'ready',
      to_state: 'submitted',
      transition_id: 'submit',
      workflow_id: 'flowdoc/single-review',
      workflow_version: 1,
      guard_results: {manifestDigest: true, submissionMet: true},
    });
  });

  it('records metadata for a schema-2 document workflow pin', async () => {
    const seeded = await seedReady();
    state.document.workflow_id = 'flowdoc/single-review';
    state.document.workflow_version = 1;

    const event = await submitDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: AUTHOR,
      claims: AUTHOR_CLAIMS,
    });

    expect(event).toMatchObject({
      fromState: 'ready',
      toState: 'submitted',
      transitionId: 'submit',
      workflowId: 'flowdoc/single-review',
      workflowVersion: 1,
    });
  });

  it('refuses an unknown workflow definition before writing an event', async () => {
    const seeded = await seedReady();
    state.document.workflow_id = 'flowdoc/unknown';
    state.document.workflow_version = 1;

    await expect(
      submitDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: AUTHOR,
      }),
    ).rejects.toMatchObject({status: 409, code: 'UnsupportedDefinition'});
    expect(state.events).toHaveLength(0);
  });

  it('refuses an unknown workflow version before writing an event', async () => {
    const seeded = await seedReady();
    state.document.workflow_id = 'flowdoc/single-review';
    state.document.workflow_version = 2;

    await expect(
      submitDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: AUTHOR,
      }),
    ).rejects.toMatchObject({status: 409, code: 'UnsupportedDefinition'});
    expect(state.events).toHaveLength(0);
  });

  it('rejects a stale manifest digest with 409 DocumentChanged', async () => {
    await seedReady();

    await expect(
      submitDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: 'f'.repeat(64),
        actor: AUTHOR,
      }),
    ).rejects.toMatchObject({status: 409, code: 'DocumentChanged'});
    expect(state.events).toHaveLength(0);
  });

  it('rejects submission when requirements are not met', async () => {
    await seedLive(liveBlocks({scope: '   '}));
    const projection = await project();

    await expect(
      submitDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: projection.manifestDigest,
        actor: AUTHOR,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'RequirementsNotMet',
      details: {
        blocks: [expect.objectContaining({key: 'scope', reason: 'empty'})],
        checks: expect.any(Array),
        blockingComments: [],
      },
    });
    expect(state.events).toHaveLength(0);
  });

  it('does not allow a second submit while in review', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      submitDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: AUTHOR,
      }),
    ).rejects.toMatchObject({status: 409, code: 'InvalidTransition'});
  });

  it('re-enters review after an explicit reopen', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [
      eventRow('submit', seeded.digest),
      eventRow('accept', seeded.digest),
      eventRow('reopen', seeded.digest, 'New evidence'),
    ];

    const event = await submitDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: AUTHOR,
    });

    expect(event.event).toBe('submit');
    expect((await project()).status).toBe('submitted');
  });

  it('resubmits a returned document after an edit falls back to draft', async () => {
    const seeded = await seedReady();
    state.events = [
      eventRow('submit', seeded.digest),
      eventRow('return', seeded.digest, 'Needs work'),
    ];
    expect((await project()).status).toBe('returned');

    await editScope(currentDocumentId, 'This policy now covers contractors.');
    const edited = await projectAsAuthor();

    expect(edited.status).toBe('draft');
    expect(edited.summary.submissionMet).toBe(true);
    expect(edited.allowedActions).toContain('submit');

    const event = await submitDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: edited.manifestDigest,
      actor: AUTHOR,
    });

    expect(event.event).toBe('submit');
    expect(event.manifestDigest).toBe(edited.manifestDigest);
    expect((await project()).status).toBe('submitted');
  });

  it('resubmits a submitted document after an edit falls back to draft', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];
    expect((await project()).status).toBe('submitted');

    await editScope(currentDocumentId, 'This policy changed during review.');
    const edited = await projectAsAuthor();

    expect(edited.status).toBe('draft');
    expect(edited.summary.submissionMet).toBe(true);
    expect(edited.allowedActions).toEqual(['submit']);

    const event = await submitDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: edited.manifestDigest,
      actor: AUTHOR,
    });

    expect(event.event).toBe('submit');
    expect((await project()).status).toBe('submitted');
  });
});

describe('acceptDocument', () => {
  it('requires every required block to be approved', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];
    state.signoffs = [
      signoffRow(BLOCK_IDS.purpose, seeded.blockDigests.get(BLOCK_IDS.purpose)!),
      signoffRow(BLOCK_IDS.scope, seeded.blockDigests.get(BLOCK_IDS.scope)!),
    ];

    await expect(
      acceptDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: REVIEWER,
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'AcceptanceNotMet',
      details: {
        blocks: expect.arrayContaining([
          expect.objectContaining({key: 'risks', reason: 'not-approved'}),
        ]),
        checks: expect.any(Array),
        blockingComments: [],
      },
    });
    expect(state.events).toHaveLength(1);
  });

  it('rejects the author with 403 SelfApproval', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      acceptDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: AUTHOR,
      }),
    ).rejects.toMatchObject({status: 403, code: 'SelfApproval'});
  });

  it('rejects a stale manifest digest with 409 DocumentChanged', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      acceptDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: 'f'.repeat(64),
        actor: REVIEWER,
      }),
    ).rejects.toMatchObject({status: 409, code: 'DocumentChanged'});
    expect(state.events).toHaveLength(1);
  });

  it('rejects accept before any submit with 409 NotSubmitted', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);

    await expect(
      acceptDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: REVIEWER,
      }),
    ).rejects.toMatchObject({status: 409, code: 'NotSubmitted'});
    expect(state.events).toHaveLength(0);
  });

  it('checks status before acceptance with no submit and no sign-offs', async () => {
    const seeded = await seedReady();

    await expect(
      acceptDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: REVIEWER,
      }),
    ).rejects.toMatchObject({status: 409, code: 'NotSubmitted'});
    expect(state.events).toHaveLength(0);
  });

  it('rejects accept while an open blocking comment has dropped it out of review', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [eventRow('submit', seeded.digest)];
    state.comments = [
      {
        id: 'thread-blocking',
        document_id: currentDocumentId,
        block_id: BLOCK_IDS.scope,
        quote: 'Needs a citation',
        blocking: true,
        resolved: false,
        created_at: stamp(),
      },
    ];

    // The blocker makes the derived status draft, so status-first asks for a
    // fresh submission before acceptance requirements are even considered.
    await expect(
      acceptDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: REVIEWER,
      }),
    ).rejects.toMatchObject({status: 409, code: 'NotSubmitted'});
    expect(state.events).toHaveLength(1);
  });

  it('records the accept transition, guards, and decision context', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [eventRow('submit', seeded.digest)];

    const event = await acceptDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: REVIEWER,
      claims: REVIEWER_CLAIMS,
    });

    expect(event).toMatchObject({
      event: 'accept',
      fromState: 'submitted',
      toState: 'accepted',
      transitionId: 'accept',
      workflowId: 'flowdoc/single-review',
      workflowVersion: 1,
    });
    expect(event.guardResults).toEqual({
      manifestDigest: true,
      submissionMet: true,
      acceptanceMet: true,
    });
    expect(event.decisionContext).toMatchObject({
      templateId: 'controlled-policy',
      templateVersion: '1.0.0',
      workflowId: 'flowdoc/single-review',
      workflowVersion: 1,
      digestVersion: 1,
      actorRoles: {base: 'reviewer', named: ['policy-reviewer']},
    });
  });

  it('refuses an unknown workflow before acceptance and writes no event', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [eventRow('submit', seeded.digest)];
    state.document.workflow_id = 'flowdoc/retired';
    state.document.workflow_version = 3;

    await expect(
      acceptDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: REVIEWER,
      }),
    ).rejects.toMatchObject({status: 409, code: 'UnsupportedDefinition'});
    expect(state.events).toHaveLength(1);
  });

  it('stores the acceptance snapshot in one transaction', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [eventRow('submit', seeded.digest)];
    state.comments = [
      {
        id: 'thread-advisory',
        document_id: currentDocumentId,
        block_id: BLOCK_IDS.purpose,
        quote: 'Could be clearer',
        blocking: false,
        resolved: false,
        created_at: stamp(),
      },
    ];

    mocks.query.mockClear();
    mocks.connect.mockClear();
    mocks.clientQuery.mockClear();
    state.document.acceptance_invalidated_at = new Date(
      Date.UTC(2026, 11, 6, 11, 0, 0),
    );

    const event = await acceptDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: REVIEWER,
      reason: 'Approved',
    });

    expect(event).toMatchObject({
      event: 'accept',
      actorId: REVIEWER.id,
      reason: 'Approved',
      manifestDigest: seeded.digest,
    });
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    // Projection happens on the pool before checkout; both DB loads and the
    // insert run on the one transaction client.
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(
      mocks.query.mock.calls.map(([sql]) => String(sql)).every((sql) => sql.includes('SELECT')),
    ).toBe(true);
    const clientSql = mocks.clientQuery.mock.calls.map(([sql]) => String(sql));
    expect(clientSql[0]).toContain('BEGIN');
    expect(clientSql[0]).not.toContain('REPEATABLE READ');
    expect(
      clientSql.filter((sql) => sql.includes('FROM documents')),
    ).toHaveLength(3);
    expect(
      clientSql.some(
        (sql) =>
          sql.includes('FROM documents') && sql.includes('FOR UPDATE'),
      ),
    ).toBe(true);
    expect(
      clientSql.some((sql) => sql.includes('INSERT INTO document_status_events')),
    ).toBe(true);
    expect(clientSql.at(-1)).toContain('COMMIT');

    const snapshot = event.snapshot as {
      template: {id: string; version: string};
      manifestDigest: string;
      workflow: {id: string; version: number};
      digestVersion: number;
      policyHash: string;
      checkVersions: Array<{kind: string; version: number}>;
      sections: Array<{key: string}>;
      locks: Array<{blockId: string; readonly: boolean; locked: boolean}>;
      blocks: Array<{
        blockId: string;
        type: string;
        required: boolean;
        digest: string;
      }>;
      signoffs: Array<{blockId: string; decision: string}>;
      blockingThreadIds: string[];
      checks: Array<{id: string; status: string}>;
      acceptedAt: string;
    };

    expect(snapshot.template).toEqual({
      id: 'controlled-policy',
      version: '1.0.0',
    });
    expect(snapshot.manifestDigest).toBe(seeded.digest);
    expect(snapshot.workflow).toEqual({
      id: 'flowdoc/single-review',
      version: 1,
    });
    expect(snapshot.digestVersion).toBe(1);
    expect(snapshot.policyHash).toBe('hash-controlled-policy');
    expect(snapshot.checkVersions).toEqual([
      {kind: 'block_filled', version: 1},
    ]);
    expect(snapshot.sections).toEqual([]);
    expect(snapshot.locks).toEqual([]);
    expect(snapshot.blocks.map((block) => block.blockId)).toEqual([
      BLOCK_IDS.purpose,
      BLOCK_IDS.scope,
      BLOCK_IDS.risks,
      BLOCK_IDS.appendix,
    ]);
    expect(snapshot.blocks.map((block) => block.digest)).toEqual(
      [
        BLOCK_IDS.purpose,
        BLOCK_IDS.scope,
        BLOCK_IDS.risks,
        BLOCK_IDS.appendix,
      ].map((blockId) => seeded.blockDigests.get(blockId)),
    );
    expect(snapshot.blocks.filter((block) => block.required)).toHaveLength(3);
    expect(snapshot.signoffs.map((signoff) => signoff.blockId)).toEqual([
      BLOCK_IDS.purpose,
      BLOCK_IDS.scope,
      BLOCK_IDS.risks,
    ]);
    expect(snapshot.signoffs.every((signoff) => signoff.decision === 'approved')).toBe(
      true,
    );
    expect(snapshot.blockingThreadIds).toEqual([]);
    expect(snapshot.checks.map((check) => [check.id, check.status])).toEqual([
      ['scope_filled', 'pass'],
    ]);
    expect(new Date(snapshot.acceptedAt).toISOString()).toBe(snapshot.acceptedAt);

    expect(state.events.at(-1)?.event).toBe('accept');
    expect(state.events.at(-1)?.snapshot).toEqual(snapshot);
    expect(state.document.acceptance_invalidated_at).toBeNull();
    expect((await project()).status).toBe('accepted');
  });

  it('records workflow, section, check, and lock evidence for a sectioned acceptance', async () => {
    const seeded = await seedSectioned();
    state.signoffs = [
      signoffRow(
        BLOCK_IDS.budget,
        seeded.blockDigests.get(BLOCK_IDS.budget)!,
      ),
      signoffRow(
        BLOCK_IDS.jurisdiction,
        seeded.blockDigests.get(BLOCK_IDS.jurisdiction)!,
      ),
    ];
    state.events = [eventRow('submit', seeded.digest)];
    state.locked.set(BLOCK_IDS.budget, false);
    state.lockEvents = [
      {
        block_id: BLOCK_IDS.budget,
        action: 'unlock',
        actor_id: 'user-amina',
        actor_name: 'Amina',
        reason: 'Finance signed off',
        created_at: stamp(),
      },
    ];

    const event = await acceptDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: REVIEWER,
    });

    const snapshot = event.snapshot as {
      workflow: {id: string; version: number};
      digestVersion: number;
      policyHash: string;
      checkVersions: Array<{kind: string; version: number}>;
      sections: Array<{key: string; ordinal: number; blocks: string[]}>;
      locks: Array<{
        blockId: string;
        readonly: boolean;
        locked: boolean;
        lastEvent: {
          action: string;
          actorName: string;
          reason: string | null;
          createdAt: string;
        } | null;
      }>;
    };

    expect(snapshot.workflow).toEqual({
      id: 'flowdoc/single-review',
      version: 1,
    });
    expect(snapshot.digestVersion).toBe(2);
    expect(snapshot.policyHash).toBe('hash-controlled-policy');
    expect(snapshot.checkVersions).toEqual([]);
    expect(snapshot.sections).toEqual([
      {key: 'finance', ordinal: 0, blocks: [BLOCK_IDS.budget]},
      {key: 'legal', ordinal: 1, blocks: [BLOCK_IDS.jurisdiction]},
    ]);
    expect(snapshot.locks).toEqual([
      expect.objectContaining({
        blockId: BLOCK_IDS.budget,
        readonly: true,
        locked: false,
        lastEvent: expect.objectContaining({
          action: 'unlock',
          actorName: 'Amina',
          reason: 'Finance signed off',
        }),
      }),
    ]);
  });
});

describe('returnDocument', () => {
  it('requires a reason', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      returnDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: REVIEWER,
        reason: '',
      }),
    ).rejects.toMatchObject({status: 422, code: 'ReasonRequired'});
    expect(state.events).toHaveLength(1);
  });

  it('records a return and derives the returned status', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    const event = await returnDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: REVIEWER,
      reason: 'Needs work',
    });

    expect(event).toMatchObject({
      event: 'return',
      reason: 'Needs work',
      manifestDigest: seeded.digest,
    });
    expect((await project()).status).toBe('returned');
    expectDocumentLock();
  });

  it('records the return transition and evaluated digest guard', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    const event = await returnDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: REVIEWER,
      reason: 'Needs work',
      claims: REVIEWER_CLAIMS,
    });

    expect(event).toMatchObject({
      event: 'return',
      fromState: 'submitted',
      toState: 'returned',
      transitionId: 'return',
      workflowId: 'flowdoc/single-review',
      workflowVersion: 1,
    });
    expect(event.guardResults).toEqual({manifestDigest: true});
    expect(event.decisionContext).toMatchObject({
      actorRoles: {base: 'reviewer', named: ['policy-reviewer']},
    });
  });

  it('rejects returning a document that is not submitted', async () => {
    const seeded = await seedReady();

    await expect(
      returnDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: REVIEWER,
        reason: 'Too early',
      }),
    ).rejects.toMatchObject({status: 409, code: 'NotSubmitted'});
  });

  it('rejects the author with 403 SelfApproval', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      returnDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: seeded.digest,
        actor: AUTHOR,
        reason: 'I return my own work',
      }),
    ).rejects.toMatchObject({status: 403, code: 'SelfApproval'});
    expect(state.events).toHaveLength(1);
  });

  it('writes no event when the manifest digest is stale', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      returnDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: 'f'.repeat(64),
        actor: REVIEWER,
        reason: 'Stale view',
      }),
    ).rejects.toMatchObject({status: 409, code: 'DocumentChanged'});
    expect(state.events).toHaveLength(1);
  });
});

describe('reopenDocument', () => {
  it('requires a reason and a reviewable state', async () => {
    const seeded = await seedReady();
    state.events = [eventRow('submit', seeded.digest)];

    await expect(
      reopenDocument({
        documentId: currentDocumentId,
        actor: REVIEWER,
        reason: '',
      }),
    ).rejects.toMatchObject({status: 422, code: 'ReasonRequired'});

    await expect(
      reopenDocument({
        documentId: currentDocumentId,
        actor: REVIEWER,
        reason: 'Too early',
      }),
    ).rejects.toMatchObject({status: 409, code: 'InvalidTransition'});
  });

  it('stays reopened across a second reopen and restarts on submit', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [
      eventRow('submit', seeded.digest),
      eventRow('accept', seeded.digest),
    ];

    const first = await reopenDocument({
      documentId: currentDocumentId,
      actor: REVIEWER,
      reason: 'New evidence',
    });
    expect(first.event).toBe('reopen');
    expect(first.manifestDigest).toBe(seeded.digest);
    expect((await project()).status).toBe('reopened');

    const second = await reopenDocument({
      documentId: currentDocumentId,
      actor: REVIEWER,
      reason: 'Still reviewing',
    });
    expect(second.event).toBe('reopen');
    expect((await project()).status).toBe('reopened');
    expectDocumentLock();

    await submitDocument({
      documentId: currentDocumentId,
      expectedManifestDigest: seeded.digest,
      actor: AUTHOR,
    });
    expect((await project()).status).toBe('submitted');
  });

  it('records the reopen transition and workflow context', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [
      eventRow('submit', seeded.digest),
      eventRow('accept', seeded.digest),
    ];

    const event = await reopenDocument({
      documentId: currentDocumentId,
      actor: REVIEWER,
      reason: 'New evidence',
      claims: REVIEWER_CLAIMS,
    });

    expect(event).toMatchObject({
      event: 'reopen',
      fromState: 'accepted',
      toState: 'reopened',
      transitionId: 'reopen',
      workflowId: 'flowdoc/single-review',
      workflowVersion: 1,
    });
    expect(event.guardResults).toEqual({});
    expect(event.decisionContext).toMatchObject({
      templateId: 'controlled-policy',
      templateVersion: '1.0.0',
      actorRoles: {base: 'reviewer', named: ['policy-reviewer']},
    });
  });

  it('rejects the author with 403 SelfApproval', async () => {
    const seeded = await seedReady();
    approveAll(seeded.blockDigests);
    state.events = [
      eventRow('submit', seeded.digest),
      eventRow('accept', seeded.digest),
    ];

    await expect(
      reopenDocument({
        documentId: currentDocumentId,
        actor: AUTHOR,
        reason: 'Mine to reopen',
      }),
    ).rejects.toMatchObject({status: 403, code: 'SelfApproval'});
  });
});

describe('assertTransition', () => {
  it('returns the built-in transition for each action/state pair', () => {
    expect(
      assertTransition({
        workflow: SINGLE_REVIEW_WORKFLOW,
        action: 'submit',
        status: 'ready',
      }),
    ).toEqual({id: 'submit', from: 'ready', to: 'submitted'});
    expect(
      assertTransition({
        workflow: SINGLE_REVIEW_WORKFLOW,
        action: 'accept',
        status: 'submitted',
      }),
    ).toEqual({id: 'accept', from: 'submitted', to: 'accepted'});
    expect(
      assertTransition({
        workflow: SINGLE_REVIEW_WORKFLOW,
        action: 'return',
        status: 'submitted',
      }),
    ).toEqual({id: 'return', from: 'submitted', to: 'returned'});
    expect(
      assertTransition({
        workflow: SINGLE_REVIEW_WORKFLOW,
        action: 'reopen',
        status: 'accepted',
      }),
    ).toEqual({id: 'reopen', from: 'accepted', to: 'reopened'});
  });

  it('keeps the NotSubmitted code for review actions outside submitted', () => {
    for (const action of ['accept', 'return'] as const) {
      for (const status of ['draft', 'ready', 'accepted', 'reopened'] as const) {
        expect(() =>
          assertTransition({
            workflow: SINGLE_REVIEW_WORKFLOW,
            action,
            status,
          }),
        ).toThrowError(
          expect.objectContaining({status: 409, code: 'NotSubmitted'}),
        );
      }
    }
  });

  it('keeps InvalidTransition for submit and reopen outside their states', () => {
    expect(() =>
      assertTransition({
        workflow: SINGLE_REVIEW_WORKFLOW,
        action: 'submit',
        status: 'submitted',
      }),
    ).toThrowError(
      expect.objectContaining({status: 409, code: 'InvalidTransition'}),
    );
    expect(() =>
      assertTransition({
        workflow: SINGLE_REVIEW_WORKFLOW,
        action: 'reopen',
        status: 'submitted',
      }),
    ).toThrowError(
      expect.objectContaining({status: 409, code: 'InvalidTransition'}),
    );
  });

  it('uses a custom definition without route changes', () => {
    const workflow: WorkflowDefinition = {
      id: 'flowdoc/staged-review',
      version: 4,
      transitions: [
        {id: 'submit-v2', action: 'submit', from: ['draft'], to: 'submitted'},
      ],
    };
    expect(
      assertTransition({workflow, action: 'submit', status: 'draft'}),
    ).toEqual({id: 'submit-v2', from: 'draft', to: 'submitted'});
  });
});

describe('document access', () => {
  it('fails 404 for a missing document', async () => {
    await seedReady();
    state.document = {
      template_id: null,
      template_version: null,
      created_by: null,
      acceptance_invalidated_at: null,
      digest_version: 1,
      workflow_id: null,
      workflow_version: null,
    };
    const missing = async (sql: string) => {
      if (
        sql === 'BEGIN' ||
        sql === 'COMMIT' ||
        sql === 'ROLLBACK'
      ) {
        return {rowCount: 0, rows: []};
      }
      if (sql.includes('FROM documents')) {
        return {rowCount: 0, rows: []};
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    };
    mocks.query.mockImplementation(missing);
    mocks.clientQuery.mockImplementation(missing);

    await expect(
      submitDocument({
        documentId: currentDocumentId,
        expectedManifestDigest: 'a'.repeat(64),
        actor: AUTHOR,
      }),
    ).rejects.toMatchObject({status: 404, code: 'NoSuchKey'});
  });
});
