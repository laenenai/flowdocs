import {randomUUID} from 'node:crypto';

import {Hocuspocus} from '@hocuspocus/server';
import {blockIdState} from '@lexical/extension';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $setState,
} from 'lexical';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import type {Actor} from '../auth.js';
import type {AccessClaims} from '../auth-types.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {setLockHocuspocus, setBlockLock} from './lock.js';
import {$createSectionNode} from '../section-node.js';
import type {LocalizedText, TemplateManifest} from './types.js';

const mocks = vi.hoisted(() => ({
  clientQuery: vi.fn(),
  connect: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
}));

vi.mock('../db-pool.js', () => ({
  pool: {
    connect: mocks.connect,
    query: mocks.query,
  },
}));

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const AUTHOR: Actor = {color: '#2563eb', id: 'user-author', name: 'Ada'};
const AMINA: Actor = {color: '#db2777', id: 'user-amina', name: 'Amina'};
const EDITOR: Actor = {color: '#16a34a', id: 'user-editor', name: 'Eli'};

const BLOCK_IDS = {
  standard_clause: 'block-standard-clause',
  notes: 'block-notes',
  jurisdiction: 'block-jurisdiction',
} as const;

const FINANCE_REVIEWER: AccessClaims = {
  actor: AMINA,
  bucket: 'acme',
  prefix: '',
  role: 'commenter',
  templateRoles: {'controlled-policy': ['finance-reviewer']},
};

const COMMENTER: AccessClaims = {
  actor: AMINA,
  bucket: 'acme',
  prefix: '',
  role: 'commenter',
};

const EDITOR_CLAIMS: AccessClaims = {
  actor: EDITOR,
  bucket: 'acme',
  prefix: '',
  role: 'editor',
};

const OWNER_CLAIMS: AccessClaims = {
  actor: AUTHOR,
  bucket: 'acme',
  prefix: '',
  role: 'owner',
};

// Raw schema-2 fixture: ACLs use the authoring spelling `edit`; the validator
// normalizes it to the internal `write` capability.
const MANIFEST = {
  schema: 2,
  id: 'controlled-policy',
  version: '2.0.0',
  defaultLocale: 'en',
  label: {en: 'Controlled policy'},
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [
    {
      key: 'finance',
      label: {en: 'Finance'},
      lockOverrideRoles: ['finance-reviewer'],
    },
    {key: 'legal', label: {en: 'Legal'}},
  ],
  acl: {
    'finance-reviewer': {
      label: {en: 'Finance reviewer'},
      sections: {finance: ['edit']},
    },
  },
  blocks: [
    {
      key: 'standard_clause',
      section: 'finance',
      type: 'paragraph',
      required: true,
      readonly: true,
      label: {en: 'Standard clause'},
      instructions: {en: 'Do not change without approval.'},
      initialText: {en: 'The standard clause.'},
    },
    {
      key: 'notes',
      section: 'finance',
      type: 'paragraph',
      required: false,
      label: {en: 'Notes'},
    },
    {
      key: 'jurisdiction',
      section: 'legal',
      type: 'paragraph',
      required: true,
      readonly: true,
      label: {en: 'Jurisdiction'},
      instructions: {en: 'State the governing law.'},
      initialText: {en: 'Governing law.'},
    },
  ],
  checks: [],
} as unknown as TemplateManifest;

type BlockState = {
  block_id: string;
  position_key: string;
  block_type: string;
  ordinal: number;
  required: boolean;
  label: LocalizedText;
  instructions: LocalizedText | null;
  section_key: string | null;
  readonly: boolean;
  locked: boolean;
};

type SectionState = {
  section_key: string;
  ordinal: number;
  label: LocalizedText;
  instructions: LocalizedText | null;
  lock_override_roles: string[] | null;
};

type LockEventRow = {
  id: string;
  document_id: string;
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
  };
  manifest: TemplateManifest | null;
  blocks: BlockState[];
  sections: SectionState[];
  events: LockEventRow[];
};

let state: DbState;
let hocuspocus: Hocuspocus;
let sequence: number;

function resetState(): void {
  sequence = 0;
  state = {
    document: {
      template_id: 'controlled-policy',
      template_version: '2.0.0',
      created_by: AUTHOR.id,
    },
    manifest: MANIFEST,
    blocks: [
      {
        block_id: BLOCK_IDS.standard_clause,
        position_key: 'standard_clause',
        block_type: 'paragraph',
        ordinal: 0,
        required: true,
        label: {en: 'Standard clause'},
        instructions: null,
        section_key: 'finance',
        readonly: true,
        locked: true,
      },
      {
        block_id: BLOCK_IDS.notes,
        position_key: 'notes',
        block_type: 'paragraph',
        ordinal: 1,
        required: false,
        label: {en: 'Notes'},
        instructions: null,
        section_key: 'finance',
        readonly: false,
        locked: false,
      },
      {
        block_id: BLOCK_IDS.jurisdiction,
        position_key: 'jurisdiction',
        block_type: 'paragraph',
        ordinal: 0,
        required: true,
        label: {en: 'Jurisdiction'},
        instructions: null,
        section_key: 'legal',
        readonly: true,
        locked: true,
      },
    ],
    sections: [
      {
        section_key: 'finance',
        ordinal: 0,
        label: {en: 'Finance'},
        instructions: null,
        lock_override_roles: ['finance-reviewer'],
      },
      {
        section_key: 'legal',
        ordinal: 1,
        label: {en: 'Legal'},
        instructions: null,
        lock_override_roles: null,
      },
    ],
    events: [],
  };
}

function stamp(): Date {
  sequence += 1;
  return new Date(Date.UTC(2026, 11, 6, 10, 0, sequence));
}

function blockRow(blockId: string): BlockState {
  const block = state.blocks.find((candidate) => candidate.block_id === blockId);
  if (block === undefined) {
    throw new Error(`Missing block ${blockId}`);
  }
  return block;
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

    if (text.includes('FROM documents') && text.includes('FOR UPDATE')) {
      return {rowCount: 1, rows: [{id: params[0]}]};
    }
    if (text.includes('FROM documents')) {
      return {rowCount: 1, rows: [state.document]};
    }
    if (text.includes('FROM templates')) {
      return state.manifest === null
        ? {rowCount: 0, rows: []}
        : {rowCount: 1, rows: [{label: state.manifest.label, manifest: state.manifest}]};
    }
    if (text.includes('FROM document_sections')) {
      return {rowCount: state.sections.length, rows: state.sections};
    }
    if (text.includes('FROM document_blocks') && text.includes('FOR UPDATE')) {
      const block = state.blocks.find(
        (candidate) =>
          candidate.block_id === params[1] &&
          state.document.template_id !== null,
      );
      return block === undefined
        ? {rowCount: 0, rows: []}
        : {rowCount: 1, rows: [{block_id: block.block_id, locked: block.locked}]};
    }
    if (text.includes('FROM document_blocks')) {
      const rows = state.blocks
        .filter(
          (block) =>
            params.length < 2 || block.block_id === (params[1] as string),
        )
        .map((block) => ({
        block_id: block.block_id,
        position_key: block.position_key,
        block_type: block.block_type,
        ordinal: block.ordinal,
        required: block.required,
        label: block.label,
        instructions: block.instructions,
        section_key: block.section_key,
        readonly: block.readonly,
        locked: block.locked,
      }));
      return {rowCount: rows.length, rows};
    }
    if (text.startsWith('UPDATE document_blocks')) {
      const block = state.blocks.find(
        (candidate) => candidate.block_id === params[1],
      );
      if (block === undefined) {
        return {rowCount: 0, rows: []};
      }
      block.locked = params[2] as boolean;
      return {rowCount: 1, rows: [{block_id: block.block_id, locked: block.locked}]};
    }
    if (text.startsWith('INSERT INTO document_block_lock_events')) {
      const [
        id,
        documentId,
        blockId,
        action,
        actorId,
        actorName,
        reason,
      ] = params as [
        string,
        string,
        string,
        'unlock' | 'lock',
        string,
        string,
        string | null,
      ];
      const row: LockEventRow = {
        id,
        document_id: documentId,
        block_id: blockId,
        action,
        actor_id: actorId,
        actor_name: actorName,
        reason,
        created_at: stamp(),
      };
      state.events.push(row);
      return {rowCount: 1, rows: [row]};
    }

    throw new Error(`Unexpected SQL in lock test: ${sql}`);
  };

  mocks.query.mockImplementation(query);
  mocks.clientQuery.mockImplementation(query);
  mocks.connect.mockImplementation(async () => ({
    query: mocks.clientQuery,
    release: mocks.release,
  }));
}

async function seedLive(): Promise<void> {
  const connection = await hocuspocus.openDirectConnection(DOCUMENT_ID, {
    user: AUTHOR,
  });
  const document = connection.document;
  if (!document) {
    throw new Error(`Document not loaded: ${DOCUMENT_ID}`);
  }
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, DOCUMENT_ID);
  try {
    await connection.transact(() => {
      editor.update(
        () => {
          $getRoot().clear();
          const finance = $createSectionNode({
            sectionKey: 'finance',
            label: 'Finance',
          });
          for (const id of [BLOCK_IDS.standard_clause, BLOCK_IDS.notes]) {
            const paragraph = $createParagraphNode().append(
              $createTextNode(`text ${id}`),
            );
            $setState(paragraph, blockIdState, id);
            finance.append(paragraph);
          }
          $getRoot().append(finance);

          const legal = $createSectionNode({
            sectionKey: 'legal',
            label: 'Legal',
          });
          const jurisdiction = $createParagraphNode().append(
            $createTextNode('Governing law.'),
          );
          $setState(jurisdiction, blockIdState, BLOCK_IDS.jurisdiction);
          legal.append(jurisdiction);
          $getRoot().append(legal);
        },
        {discrete: true},
      );
    });
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
}

async function lockEvents(blockId: string): Promise<LockEventRow[]> {
  return state.events.filter((event) => event.block_id === blockId);
}

function expectDocumentLockOrder(): void {
  const sql = mocks.clientQuery.mock.calls.map(([query]) => String(query));
  const documentLock = sql.findIndex(
    (query) => query.includes('FROM documents') && query.includes('FOR UPDATE'),
  );
  const blockLock = sql.findIndex(
    (query) => query.includes('FROM document_blocks') && query.includes('FOR UPDATE'),
  );
  expect(documentLock).toBeGreaterThanOrEqual(0);
  expect(blockLock).toBeGreaterThan(documentLock);
}

beforeEach(() => {
  vi.clearAllMocks();
  hocuspocus = new Hocuspocus({quiet: true});
  setLockHocuspocus(hocuspocus);
  resetState();
  installQueries();
});

afterEach(async () => {
  for (const document of [...hocuspocus.documents.values()]) {
    await hocuspocus.unloadDocument(document);
  }
});

describe('setBlockLock', () => {
  it('unlocks a readonly block for an override role and records the event', async () => {
    await seedLive();

    const result = await setBlockLock({
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      locked: false,
      actor: AMINA,
      claims: FINANCE_REVIEWER,
      reason: 'Finance signed off',
    });

    expect(result).toMatchObject({
      blockId: BLOCK_IDS.standard_clause,
      locked: false,
      event: {
        action: 'unlock',
        actorId: AMINA.id,
        actorName: 'Amina',
        reason: 'Finance signed off',
      },
    });
    expect(blockRow(BLOCK_IDS.standard_clause).locked).toBe(false);
    expect(await lockEvents(BLOCK_IDS.standard_clause)).toHaveLength(1);
    // Two checkouts: the live-section read holds the Postgres agent lock,
    // and the audit write runs in its own document transaction.
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expectDocumentLockOrder();
  });

  it('refuses a non-owner without the override role', async () => {
    await seedLive();

    await expect(
      setBlockLock({
        documentId: DOCUMENT_ID,
        blockId: BLOCK_IDS.standard_clause,
        locked: false,
        actor: AMINA,
        claims: COMMENTER,
      }),
    ).rejects.toMatchObject({status: 403, code: 'UnlockDenied'});
    expect(await lockEvents(BLOCK_IDS.standard_clause)).toHaveLength(0);
    expect(blockRow(BLOCK_IDS.standard_clause).locked).toBe(true);
  });

  it('lets a base owner bypass a narrower override list', async () => {
    await seedLive();

    const result = await setBlockLock({
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      locked: false,
      actor: AUTHOR,
      claims: OWNER_CLAIMS,
    });

    expect(result.locked).toBe(false);
    expect(result.event).toMatchObject({action: 'unlock', actorName: 'Ada'});
  });

  it('lets a section editor re-lock a readonly block', async () => {
    await seedLive();
    await setBlockLock({
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      locked: false,
      actor: AMINA,
      claims: FINANCE_REVIEWER,
    });

    const result = await setBlockLock({
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      locked: true,
      actor: EDITOR,
      claims: EDITOR_CLAIMS,
      reason: 'Closing the clause',
    });

    expect(result.locked).toBe(true);
    expect(result.event).toMatchObject({
      action: 'lock',
      actorName: 'Eli',
      reason: 'Closing the clause',
    });
    expect(blockRow(BLOCK_IDS.standard_clause).locked).toBe(true);
  });

  it('refuses a re-lock by an actor without edit on the section', async () => {
    await seedLive();
    await setBlockLock({
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      locked: false,
      actor: AMINA,
      claims: FINANCE_REVIEWER,
    });

    await expect(
      setBlockLock({
        documentId: DOCUMENT_ID,
        blockId: BLOCK_IDS.standard_clause,
        locked: true,
        actor: AMINA,
        claims: COMMENTER,
      }),
    ).rejects.toMatchObject({status: 403, code: 'WriteDenied'});
    expect((await lockEvents(BLOCK_IDS.standard_clause)).map((row) => row.action)).toEqual([
      'unlock',
    ]);
  });

  it('rejects a block that is not readonly with 409 NotReadonly', async () => {
    await seedLive();

    await expect(
      setBlockLock({
        documentId: DOCUMENT_ID,
        blockId: BLOCK_IDS.notes,
        locked: true,
        actor: EDITOR,
        claims: EDITOR_CLAIMS,
      }),
    ).rejects.toMatchObject({status: 409, code: 'NotReadonly'});
  });

  it('rejects a block outside the document with 404 BlockNotFound', async () => {
    await seedLive();

    await expect(
      setBlockLock({
        documentId: DOCUMENT_ID,
        blockId: 'block-missing',
        locked: false,
        actor: EDITOR,
        claims: EDITOR_CLAIMS,
      }),
    ).rejects.toMatchObject({status: 404, code: 'BlockNotFound'});
  });

  it('is a no-op when already unlocked and writes no event', async () => {
    await seedLive();
    await setBlockLock({
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      locked: false,
      actor: AMINA,
      claims: FINANCE_REVIEWER,
    });

    const second = await setBlockLock({
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      locked: false,
      actor: AMINA,
      claims: FINANCE_REVIEWER,
    });

    expect(second).toEqual({
      blockId: BLOCK_IDS.standard_clause,
      locked: false,
    });
    expect(second.event).toBeUndefined();
    expect(await lockEvents(BLOCK_IDS.standard_clause)).toHaveLength(1);
  });

  it('keeps event history across re-lock and unlock', async () => {
    await seedLive();
    const unlockInput = {
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      actor: AMINA,
      claims: FINANCE_REVIEWER,
    };
    const lockInput = {
      documentId: DOCUMENT_ID,
      blockId: BLOCK_IDS.standard_clause,
      actor: EDITOR,
      claims: EDITOR_CLAIMS,
    };

    await setBlockLock({...unlockInput, locked: false});
    await setBlockLock({...lockInput, locked: true});
    await setBlockLock({...unlockInput, locked: false});

    const events = await lockEvents(BLOCK_IDS.standard_clause);
    expect(events.map((event) => event.action)).toEqual([
      'unlock',
      'lock',
      'unlock',
    ]);
    expect(state.events).toHaveLength(3);
  });
});
