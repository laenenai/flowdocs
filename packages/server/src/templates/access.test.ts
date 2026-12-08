import {Hocuspocus} from '@hocuspocus/server';
import {blockIdState} from '@lexical/extension';
import {$createParagraphNode, $createTextNode, $getRoot, $setState} from 'lexical';
import type {Request} from 'express';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import type {Actor} from '../auth.js';
import type {AccessClaims} from '../auth-types.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {$createSectionNode} from '../section-node.js';
import type {LocalizedText, TemplateManifest} from './types.js';
import {requireBlockAccess, requireThreadAccess, threadAllows} from './access.js';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  requireDocumentAccess: vi.fn(),
  requireTreeContentCapability: vi.fn(),
}));

vi.mock('../tree/content-access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tree/content-access.js')>()),
  requireTreeContentCapability: mocks.requireTreeContentCapability,
}));

vi.mock('../db-pool.js', () => ({
  pool: {
    query: mocks.query,
    connect: vi.fn(async () => ({query: mocks.query, release: vi.fn()})),
  },
}));

vi.mock('../auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth.js')>()),
  requireDocumentAccess: mocks.requireDocumentAccess,
}));

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const AUTHOR: Actor = {color: '#2563eb', id: 'user-author', name: 'Ada'};
const AMINA: Actor = {color: '#db2777', id: 'user-amina', name: 'Amina'};
const ELI: Actor = {color: '#16a34a', id: 'user-editor', name: 'Eli'};

const BLOCK_IDS = {
  budget: 'block-budget',
  locked_clause: 'block-locked-clause',
  jurisdiction: 'block-jurisdiction',
  untracked: 'block-untracked',
} as const;

const FINANCE_EDITOR: AccessClaims = {
  actor: AMINA,
  bucket: 'acme',
  prefix: '',
  role: 'commenter',
  templateRoles: {'controlled-policy': ['finance-reviewer']},
};

const BASE_EDITOR: AccessClaims = {
  actor: ELI,
  bucket: 'acme',
  prefix: '',
  role: 'editor',
};

const OWNER: AccessClaims = {
  actor: AUTHOR,
  bucket: 'acme',
  prefix: '',
  role: 'owner',
};

const BASE_COMMENTER: AccessClaims = {
  actor: AMINA,
  bucket: 'acme',
  prefix: '',
  role: 'commenter',
};

const BASE_REVIEWER: AccessClaims = {
  actor: {color: '#7c3aed', id: 'user-reviewer', name: 'Rae'},
  bucket: 'acme',
  prefix: '',
  role: 'reviewer',
};

const MANIFEST = {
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
      label: {en: 'Budget'},
      instructions: {en: 'State the budget.'},
      initialText: {en: 'Budget.'},
    },
    {
      key: 'locked_clause',
      section: 'finance',
      type: 'paragraph',
      required: true,
      readonly: true,
      label: {en: 'Locked clause'},
      instructions: {en: 'Do not edit without approval.'},
      initialText: {en: 'Standard clause.'},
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
} as unknown as TemplateManifest;

type BlockState = {
  block_id: string;
  section_key: string | null;
  readonly: boolean;
  locked: boolean;
};

type DbState = {
  document: {
    template_id: string | null;
    template_version: string | null;
    created_by: string | null;
  };
  manifest: TemplateManifest | null;
  blocks: BlockState[];
  threads: Array<{id: string; block_id: string | null}>;
  assets: Array<{id: string; sha256: string}>;
};

let state: DbState;
let hocuspocus: Hocuspocus;
let currentClaims: AccessClaims;

function resetState(): void {
  state = {
    document: {
      template_id: 'controlled-policy',
      template_version: '2.0.0',
      created_by: AUTHOR.id,
    },
    manifest: MANIFEST,
    blocks: [
      {
        block_id: BLOCK_IDS.budget,
        section_key: 'finance',
        readonly: false,
        locked: false,
      },
      {
        block_id: BLOCK_IDS.locked_clause,
        section_key: 'finance',
        readonly: true,
        locked: true,
      },
      {
        block_id: BLOCK_IDS.jurisdiction,
        section_key: 'legal',
        readonly: false,
        locked: false,
      },
    ],
    threads: [
      {id: 'thread-finance', block_id: BLOCK_IDS.budget},
      {id: 'thread-legal', block_id: BLOCK_IDS.jurisdiction},
      {id: 'thread-document', block_id: null},
      // A thread whose block was deleted and was never in the registry (an
      // optional author-added block): neither live nor tracked.
      {id: 'thread-orphan', block_id: 'block-deleted'},
    ],
    assets: [],
  };
}

function installQueries(): void {
  mocks.query.mockImplementation(
    async (sql: string, params: unknown[] = []) => {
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

      if (text.includes('FROM documents')) {
        return {rowCount: 1, rows: [state.document]};
      }
      if (text.includes('FROM templates')) {
        return state.manifest === null
          ? {rowCount: 0, rows: []}
          : {rowCount: 1, rows: [{manifest: state.manifest}]};
      }
      if (text.includes('FROM document_blocks')) {
        const block = state.blocks.find(
          (candidate) => candidate.block_id === params[1],
        );
        return block === undefined
          ? {rowCount: 0, rows: []}
          : {rowCount: 1, rows: [block]};
      }
      if (text.includes('FROM document_assets')) {
        return {rowCount: state.assets.length, rows: state.assets};
      }
      if (text.includes('FROM comment_threads')) {
        const thread = state.threads.find(
          (candidate) => candidate.id === params[1],
        );
        return thread === undefined
          ? {rowCount: 0, rows: []}
          : {rowCount: 1, rows: [thread]};
      }
      throw new Error(`Unexpected SQL in access test: ${sql}`);
    },
  );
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
          for (const id of [
            BLOCK_IDS.budget,
            BLOCK_IDS.locked_clause,
            BLOCK_IDS.untracked,
          ]) {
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

function request(): Request {
  return {} as Request;
}

async function expectHttpError(
  action: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await expect(action).rejects.toMatchObject({status, code});
}

beforeEach(() => {
  vi.clearAllMocks();
  hocuspocus = new Hocuspocus({quiet: true});
  resetState();
  installQueries();
  currentClaims = BASE_EDITOR;
  mocks.requireDocumentAccess.mockImplementation(async () => currentClaims);
});

afterEach(async () => {
  for (const document of [...hocuspocus.documents.values()]) {
    await hocuspocus.unloadDocument(document);
  }
});

describe('requireBlockAccess', () => {
  it('requires the mutation capability centrally before nested policy', async () => {
    await seedLive();
    currentClaims = BASE_EDITOR;
    await requireBlockAccess(
      request(), hocuspocus, DOCUMENT_ID, BLOCK_IDS.budget, 'write',
    );
    expect(mocks.requireTreeContentCapability).toHaveBeenCalledWith(
      expect.anything(), currentClaims, DOCUMENT_ID, 'write',
    );
  });

  it('lets a section editor write their block and refuses another section', async () => {
    await seedLive();
    currentClaims = FINANCE_EDITOR;

    await expect(
      requireBlockAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        BLOCK_IDS.budget,
        'write',
      ),
    ).resolves.toMatchObject({
      blockId: BLOCK_IDS.budget,
      documentId: DOCUMENT_ID,
      sectionKey: 'finance',
      readonly: false,
      locked: false,
    });

    await expectHttpError(
      requireBlockAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        BLOCK_IDS.jurisdiction,
        'write',
      ),
      403,
      'WriteDenied',
    );
  });

  it('keeps a base editor on every section', async () => {
    await seedLive();
    currentClaims = BASE_EDITOR;

    await expect(
      requireBlockAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        BLOCK_IDS.budget,
        'write',
      ),
    ).resolves.toMatchObject({sectionKey: 'finance'});
    await expect(
      requireBlockAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        BLOCK_IDS.jurisdiction,
        'write',
      ),
    ).resolves.toMatchObject({sectionKey: 'legal'});
  });

  it('refuses writes to a locked block even for a base editor', async () => {
    await seedLive();
    currentClaims = BASE_EDITOR;

    await expectHttpError(
      requireBlockAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        BLOCK_IDS.locked_clause,
        'write',
      ),
      409,
      'BlockLocked',
    );
  });

  it('resolves an untracked live block from its parent section', async () => {
    await seedLive();
    currentClaims = FINANCE_EDITOR;

    await expect(
      requireBlockAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        BLOCK_IDS.untracked,
        'write',
      ),
    ).resolves.toMatchObject({
      blockId: BLOCK_IDS.untracked,
      sectionKey: 'finance',
      readonly: false,
      locked: false,
    });
  });

  it('returns 404 for a block that is neither live nor tracked', async () => {
    await seedLive();
    currentClaims = BASE_EDITOR;

    await expectHttpError(
      requireBlockAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'block-missing',
        'write',
      ),
      404,
      'BlockNotFound',
    );
  });
});

describe('requireThreadAccess', () => {
  it.each(['comment', 'review'] as const)(
    'requires %s centrally before deciding the thread action',
    async (capability) => {
      await seedLive();
      currentClaims = BASE_REVIEWER;
      await requireThreadAccess(
        request(), hocuspocus, DOCUMENT_ID, 'thread-finance', capability,
      );
      expect(mocks.requireTreeContentCapability).toHaveBeenCalledWith(
        expect.anything(), currentClaims, DOCUMENT_ID, capability,
      );
    },
  );

  it('scopes a block thread to the live section', async () => {
    await seedLive();
    currentClaims = FINANCE_EDITOR;

    await expect(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-finance',
        'review',
      ),
    ).resolves.toMatchObject({
      blockId: BLOCK_IDS.budget,
      sectionKey: 'finance',
    });

    await expectHttpError(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-legal',
        'review',
      ),
      403,
      'ReviewDenied',
    );

    // The named finance role does not remove the base comment capability on
    // another section.
    await expect(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-legal',
        'comment',
      ),
    ).resolves.toMatchObject({sectionKey: 'legal'});
  });

  it('uses base capabilities for a document-level thread', async () => {
    await seedLive();
    currentClaims = BASE_COMMENTER;

    await expect(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-document',
        'comment',
      ),
    ).resolves.toMatchObject({blockId: '', sectionKey: null});
    await expectHttpError(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-document',
        'review',
      ),
      403,
      'ReviewDenied',
    );

    currentClaims = BASE_REVIEWER;
    await expect(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-document',
        'review',
      ),
    ).resolves.toBeDefined();
  });

  it('lets the document author mark a document-level blocker', async () => {
    await seedLive();
    currentClaims = OWNER;

    // Blocking is a review assertion, not an approval: self-approval never
    // gates it.
    await expect(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-document',
        'review',
      ),
    ).resolves.toBeDefined();
  });

  it('keeps an orphaned block thread manageable with base capabilities', async () => {
    await seedLive();
    currentClaims = BASE_REVIEWER;

    await expect(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-orphan',
        'review',
      ),
    ).resolves.toMatchObject({blockId: '', sectionKey: null});

    currentClaims = BASE_COMMENTER;
    await expectHttpError(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-orphan',
        'review',
      ),
      403,
      'ReviewDenied',
    );
    await expect(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-orphan',
        'comment',
      ),
    ).resolves.toBeDefined();
  });

  it('returns 404 for an unknown thread', async () => {
    await seedLive();

    await expectHttpError(
      requireThreadAccess(
        request(),
        hocuspocus,
        DOCUMENT_ID,
        'thread-missing',
        'comment',
      ),
      404,
      'ThreadNotFound',
    );
  });
});

describe('threadAllows', () => {
  it('checks a secondary capability without throwing', async () => {
    await seedLive();
    currentClaims = FINANCE_EDITOR;

    await expect(
      threadAllows(
        FINANCE_EDITOR,
        hocuspocus,
        DOCUMENT_ID,
        'thread-finance',
        'review',
      ),
    ).resolves.toBe(true);
    await expect(
      threadAllows(
        FINANCE_EDITOR,
        hocuspocus,
        DOCUMENT_ID,
        'thread-legal',
        'review',
      ),
    ).resolves.toBe(false);
    await expect(
      threadAllows(
        FINANCE_EDITOR,
        hocuspocus,
        DOCUMENT_ID,
        'thread-missing',
        'review',
      ),
    ).resolves.toBe(false);
  });

  it('lets a base reviewer clear an orphaned blocker but not a commenter', async () => {
    await seedLive();

    await expect(
      threadAllows(
        BASE_REVIEWER,
        hocuspocus,
        DOCUMENT_ID,
        'thread-orphan',
        'review',
      ),
    ).resolves.toBe(true);
    await expect(
      threadAllows(
        BASE_COMMENTER,
        hocuspocus,
        DOCUMENT_ID,
        'thread-orphan',
        'review',
      ),
    ).resolves.toBe(false);
  });
});
