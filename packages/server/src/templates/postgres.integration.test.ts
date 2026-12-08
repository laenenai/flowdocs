// Real-database gate for the template lifecycle and its security invariants.
//
// The unit suites pin SQL shapes against a mocked pool and the service tests
// pin pure decisions. This file runs the whole path against Postgres:
// publish a bucket-scoped template, create a document from it through the
// HTTP API, verify the block registry and digests, submit, approve, accept,
// then exercise stale digests, cross-bucket access, self-approval, blocking
// comments, concurrent decisions, and the accept/blocking lock race.
//
// Gating: the suite only runs with TEST_DATABASE_URL set (scripts/ci.mjs
// starts a disposable database and applies the migrations first). Without the
// variable every test below skips and the normal suite is unaffected.
//
// Local recipe (the environment used for this task):
//
//   initdb -D .task12-pgdata -U lexical --auth=trust
//   pg_ctl -D .task12-pgdata -o "-p 55432 -k /tmp/f12s" start
//   createdb -h 127.0.0.1 -p 55432 -U lexical lexical
//   export TEST_DATABASE_URL=postgres://lexical@127.0.0.1:55432/lexical
//   export DATABASE_URL="$TEST_DATABASE_URL"
//   npm run db:migrate
//   npm test -w @lexical-collab/server -- src/templates/postgres.integration.test.ts
//
// Isolation: every run uses unique buckets, a unique template id, unique
// document titles, and a unique migration schema. Cleanup deletes every row it
// created (documents cascade their blocks, sign-offs, events, threads, keys,
// and versions) and the suite asserts zero rows remain. It never truncates a
// shared table and never points DATABASE_URL at a developer's .env.

// Must stay the first import: it forces DATABASE_URL to TEST_DATABASE_URL and
// fills the safe local provider defaults before env.ts or db-pool.ts load.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {fileURLToPath} from 'node:url';

import {Database} from '@hocuspocus/extension-database';
import {Hocuspocus} from '@hocuspocus/server';
import {$getBlockById} from '@lexical/extension';
import {
  $createTableCellNode,
  $createTableRowNode,
  $isTableNode,
} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
} from 'lexical';
import {Client} from 'pg';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import * as Y from 'yjs';

import {createApi} from '../api.js';
import {signDevToken} from '../auth-dev.js';
import type {Actor, DocumentRole} from '../auth-types.js';
import {createBucket, deleteBucket} from '../buckets-db.js';
import {storeDocumentRevision} from '../document-persistence.js';
import {getDocumentState, pool, updateDocumentState} from '../db.js';
import {insertVersion} from '../history-db.js';
import {HistoryRecorder, summarizeStates} from '../history.js';
import {createYStateFromMarkdown} from '../markdown.js';
import {withLiveDocument} from '../live-document.js';
import {
  getMigrationStatus,
  rollbackMigration,
  runMigrations,
} from '../migrations.js';
import {$isSectionNode} from '../section-node.js';
import {loadTemplateSource} from './authoring.js';
import {publishTemplate} from './db.js';
import {manifestDigestForDocument} from './digest.js';
import {projectDocument} from './projection.js';
import type {
  RequirementsProjection,
  TemplateBlockInstance,
  TemplateManifest,
} from './types.js';
import {parseTemplateManifest} from './validate.js';

const MIGRATIONS_DIR = new URL('../../../../migrations', import.meta.url)
  .pathname;

const SUFFIX = randomUUID().replaceAll('-', '').slice(0, 12);
const BUCKET = `task12-${SUFFIX}`;
const OTHER_BUCKET = `task12-other-${SUFFIX}`;
const MOVE_BUCKET = `task12-move-${SUFFIX}`;
const TEMPLATE_ID = `task12-policy-${SUFFIX}`;
const SCHEMA2_TEMPLATE_ID = `task12-sections-${SUFFIX}`;
const SCHEMA3_TEMPLATE_ID = `task12-schema3-${SUFFIX}`;
const BAD_CHECK_TEMPLATE_ID = `task12-badcheck-${SUFFIX}`;
// The end-to-end suite publishes the real YAML fixture. The id is overridden
// to keep the suite rerunnable: `templates` is keyed by (id, version), so a
// concurrent or retried run must not collide with the showcase template.
const YAML_TEMPLATE_ID = `task14-vendor-policy-${SUFFIX}`;
const YAML_FIXTURE_PATH = fileURLToPath(
  new URL('../../../../templates/vendor-policy/1.0.0.yaml', import.meta.url),
);
const TEMPLATE_VERSION = '1.0.0';

const AUTHOR = {name: 'Task Twelve Author', role: 'owner' as DocumentRole};
const REVIEWER = {
  name: 'Task Twelve Reviewer',
  role: 'reviewer' as DocumentRole,
};
const SECOND_REVIEWER = {
  name: 'Task Twelve Second Reviewer',
  role: 'reviewer' as DocumentRole,
};

const FINANCE_ROLE_NAME = 'Amina Finance';
const LEGAL_ROLE_NAME = 'Lee Legal';
const OWNER_APPROVER_NAME = 'Olivia Approver';

const AUTHOR_ACTOR: Actor = {id: `dev:${AUTHOR.name}`, name: AUTHOR.name};
const REVIEWER_ACTOR: Actor = {
  id: `dev:${REVIEWER.name}`,
  name: REVIEWER.name,
};
const SECOND_REVIEWER_ACTOR: Actor = {
  id: `dev:${SECOND_REVIEWER.name}`,
  name: SECOND_REVIEWER.name,
};

const MANIFEST: TemplateManifest = {
  schema: 1,
  id: TEMPLATE_ID,
  version: TEMPLATE_VERSION,
  defaultLocale: 'en',
  label: {en: 'Task twelve controlled policy'},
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
      initialText: {en: 'This policy covers the controlled process.'},
    },
  ],
  checks: [],
};

// Raw schema-2 fixture: ACL capabilities use the authoring vocabulary
// (`edit`); `parseTemplateManifest` normalizes them to `write`.
const SCHEMA2_MANIFEST: TemplateManifest = {
  schema: 2,
  id: SCHEMA2_TEMPLATE_ID,
  version: TEMPLATE_VERSION,
  defaultLocale: 'en',
  label: {en: 'Task twelve sectioned policy'},
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [
    {
      key: 'finance',
      label: {en: 'Finance'},
      instructions: {en: 'Budget, assumptions, and financial risks.'},
      lockOverrideRoles: ['finance-reviewer'],
    },
    {
      key: 'legal',
      label: {en: 'Legal'},
      instructions: {en: 'Jurisdiction, obligations, and approvals.'},
    },
  ],
  acl: {
    'finance-reviewer': {
      label: {en: 'Finance reviewer'},
      sections: {finance: ['edit']},
    },
    'legal-person': {
      label: {en: 'Legal counsel'},
      sections: {legal: ['edit']},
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
      table: {
        columns: ['Cost centre', 'Amount'],
        initialRows: [['Platform', '120000']],
      },
    },
    {
      key: 'assumptions',
      section: 'finance',
      type: 'paragraph',
      required: false,
      label: {en: 'Assumptions'},
      initialText: {en: 'Modeling notes'},
    },
    {
      key: 'jurisdiction',
      section: 'legal',
      type: 'paragraph',
      required: true,
      label: {en: 'Jurisdiction'},
      instructions: {en: 'State the governing law.'},
      initialText: {en: 'Governing law'},
    },
  ],
  checks: [],
} as unknown as TemplateManifest;

type ApiResult = {status: number; body: any};

type RequirementBlock = RequirementsProjection['blocks'][number];

let server: Server | undefined;
let baseUrl = '';
let hocuspocus: Hocuspocus | undefined;
let admin: Client | undefined;
let migrationAdmin: Client | undefined;
let yamlManifest: TemplateManifest | undefined;

const createdDocumentIds: string[] = [];

function requireHarness(): {
  hocuspocus: Hocuspocus;
  admin: Client;
} {
  if (hocuspocus === undefined || admin === undefined) {
    throw new Error('The template Postgres harness was not initialized');
  }
  return {hocuspocus, admin};
}

async function request(
  path: string,
  {
    method = 'GET',
    token,
    body,
  }: {method?: string; token?: string; body?: unknown} = {},
): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  if (token !== undefined) {
    headers.authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers,
    method,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return {body: parsed, status: response.status};
}

async function tokenFor(
  role: DocumentRole,
  name: string,
  bucket = BUCKET,
): Promise<string> {
  return signDevToken({bucket, name, prefix: '', role});
}

async function tokenForRoles(
  role: DocumentRole,
  name: string,
  templateRoles: Record<string, string[]>,
  bucket = BUCKET,
): Promise<string> {
  return signDevToken({bucket, name, prefix: '', role, templateRoles});
}

async function createDocument(title: string): Promise<string> {
  const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
  const created = await request(`/api/buckets/${BUCKET}/documents`, {
    body: {
      templateId: TEMPLATE_ID,
      templateVersion: TEMPLATE_VERSION,
      title,
    },
    method: 'POST',
    token: authorToken,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = String(created.body.id);
  createdDocumentIds.push(id);
  return id;
}

async function createSectionedDocument(title: string): Promise<string> {
  const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
  const created = await request(`/api/buckets/${BUCKET}/documents`, {
    body: {
      templateId: SCHEMA2_TEMPLATE_ID,
      templateVersion: TEMPLATE_VERSION,
      title,
    },
    method: 'POST',
    token: authorToken,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = String(created.body.id);
  createdDocumentIds.push(id);
  return id;
}

/**
 * Publish the real schema-2 YAML fixture with a run-unique template id.
 * The file is the authoring contract the publish CLI validates, so the
 * end-to-end suite exercises the same bytes a deployment would.
 */
async function publishYamlFixture(): Promise<TemplateManifest> {
  if (yamlManifest !== undefined) {
    return yamlManifest;
  }
  const source = await readFile(YAML_FIXTURE_PATH, 'utf8');
  const raw = loadTemplateSource(source, 'templates/vendor-policy/1.0.0.yaml');
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('The YAML fixture must be a mapping');
  }
  // This mirrors `templates:publish`: validate the YAML fixture, then store
  // the normalized canonical manifest the CLI would publish.
  const manifest = parseTemplateManifest({...raw, id: YAML_TEMPLATE_ID});
  await publishTemplate({
    bucket: BUCKET,
    createdBy: 'task14-ops',
    manifest,
    scope: 'bucket',
  });
  yamlManifest = manifest;
  return manifest;
}

async function createFromTemplate(
  template: Pick<TemplateManifest, 'id' | 'version'>,
  {title}: {title: string},
): Promise<string> {
  const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
  const created = await request(`/api/buckets/${BUCKET}/documents`, {
    body: {
      templateId: template.id,
      templateVersion: template.version,
      title,
    },
    method: 'POST',
    token: authorToken,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = String(created.body.id);
  createdDocumentIds.push(id);
  return id;
}

/**
 * Fill tracked blocks through the same block-markdown route an author uses.
 * A table that is seeded by the template already satisfies its row checks; a
 * caller only names the paragraph blocks that need content.
 */
async function fillBlocks(
  documentId: string,
  markdownByKey: Record<string, string>,
): Promise<void> {
  const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
  const projection = await requirements(documentId, authorToken);
  for (const [key, markdown] of Object.entries(markdownByKey)) {
    const block = blockByKey(projection, key);
    const result = await request(
      `/api/documents/${documentId}/blocks/${block.blockId}/markdown`,
      {body: {markdown}, method: 'PUT', token: authorToken},
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
  }
}

/** Move a block's live section membership through the headless editor. */
async function moveBlockToSection(
  documentId: string,
  key: string,
  sectionKey: string,
): Promise<void> {
  const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
  const projection = await requirements(documentId, authorToken);
  const blockId = blockByKey(projection, key).blockId;
  await withLiveDocument(
    requireHarness().hocuspocus,
    documentId,
    ({editor, transact}) =>
      transact(() => {
        editor.update(
          () => {
            const node = $getBlockById(blockId);
            if (node === null) {
              throw new Error(`${key} block is missing`);
            }
            const target = $getRoot()
              .getChildren()
              .find(
                (child) =>
                  $isSectionNode(child) &&
                  child.getSectionKey() === sectionKey,
              );
            if (target === undefined || !$isSectionNode(target)) {
              throw new Error(`${sectionKey} section is missing`);
            }
            node.remove();
            target.append(node);
          },
          {discrete: true},
        );
      }),
  );
}

async function requirements(
  documentId: string,
  token: string,
): Promise<RequirementsProjection> {
  const result = await request(`/api/documents/${documentId}/requirements`, {
    token,
  });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body as RequirementsProjection;
}

function blockByKey(
  projection: RequirementsProjection,
  key: string,
): RequirementBlock {
  const block = projection.blocks.find((candidate) => candidate.key === key);
  if (block === undefined) {
    throw new Error(`Requirement block ${key} is missing`);
  }
  return block;
}

async function submit(
  documentId: string,
  token: string,
  manifestDigest: string,
): Promise<ApiResult> {
  return request(`/api/documents/${documentId}/submit`, {
    body: {expectedManifestDigest: manifestDigest},
    method: 'POST',
    token,
  });
}

async function approve(
  documentId: string,
  token: string,
  blockId: string,
  expectedDigest: string,
  decision: 'approved' | 'changes_requested' = 'approved',
): Promise<ApiResult> {
  return request(`/api/documents/${documentId}/blocks/${blockId}/approval`, {
    body: {
      decision,
      expectedDigest,
      ...(decision === 'changes_requested'
        ? {reason: 'Please revise this section'}
        : {}),
    },
    method: 'POST',
    token,
  });
}

async function accept(
  documentId: string,
  token: string,
  manifestDigest: string,
): Promise<ApiResult> {
  return request(`/api/documents/${documentId}/accept`, {
    body: {expectedManifestDigest: manifestDigest},
    method: 'POST',
    token,
  });
}

async function approveAllRequired(
  documentId: string,
  projection: RequirementsProjection,
  token: string,
): Promise<void> {
  for (const block of projection.blocks.filter((row) => row.required)) {
    const result = await approve(documentId, token, block.blockId, block.digest);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
  }
}

type StatusEventRow = {
  event: string;
  actor_id: string;
  reason: string | null;
  from_state: string | null;
  to_state: string | null;
  transition_id: string | null;
  workflow_id: string | null;
  workflow_version: number | null;
  guard_results: Record<string, boolean> | null;
  decision_context: Record<string, unknown> | null;
};

async function statusEvents(documentId: string): Promise<StatusEventRow[]> {
  const {admin: db} = requireHarness();
  const result = await db.query<StatusEventRow>(
    `SELECT event, actor_id, reason, from_state, to_state, transition_id,
            workflow_id, workflow_version, guard_results, decision_context
       FROM document_status_events
      WHERE document_id = $1
      ORDER BY seq ASC`,
    [documentId],
  );
  return result.rows;
}

async function signoffCount(documentId: string): Promise<number> {
  const {admin: db} = requireHarness();
  const result = await db.query<{count: number}>(
    `SELECT count(*)::int AS count
       FROM document_block_signoffs
      WHERE document_id = $1`,
    [documentId],
  );
  return result.rows[0]!.count;
}

async function waitForLockWaiter(): Promise<void> {
  const {admin: db} = requireHarness();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await db.query<{count: number}>(
      `SELECT count(*)::int AS count
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'`,
    );
    if (result.rows[0]!.count > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('The accept request never waited on the document lock');
}

describe('TEST_DATABASE_URL gating', () => {
  it('gates on the trimmed TEST_DATABASE_URL value', () => {
    expect(TEST_DATABASE_URL).toBe(
      (process.env.TEST_DATABASE_URL ?? '').trim(),
    );
    expect(TEST_DATABASE_URL.trim()).toBe(TEST_DATABASE_URL);
  });
});

describe.skipIf(!TEST_DATABASE_URL)(
  'template lifecycle (real Postgres)',
  () => {
    beforeAll(async () => {
      const schemaCheck = new Client({connectionString: TEST_DATABASE_URL});
      await schemaCheck.connect();
      try {
        // One actionable failure instead of per-test pg errors when the
        // variable points at a database without the migrations applied.
        const tables = await schemaCheck.query<{table_name: string}>(
          `SELECT table_name FROM information_schema.tables
            WHERE table_schema = current_schema()
              AND table_name IN ('templates', 'document_blocks',
                                 'document_block_signoffs',
                                 'document_status_events',
                                 'comment_blocking_events')`,
        );
        expect(
          tables.rows.map((row) => row.table_name).sort(),
          'TEST_DATABASE_URL is set but the template migrations are not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
        ).toEqual([
          'comment_blocking_events',
          'document_block_signoffs',
          'document_blocks',
          'document_status_events',
          'templates',
        ]);
      } finally {
        await schemaCheck.end();
      }

      admin = new Client({connectionString: TEST_DATABASE_URL});
      await admin.connect();

      hocuspocus = new Hocuspocus({
        quiet: true,
        extensions: [
          new Database({
            fetch: ({documentName}) => getDocumentState(documentName),
            store: ({documentName, state}) =>
              updateDocumentState(documentName, state),
          }),
        ],
      });

      const app = createApi(
        hocuspocus,
        new HistoryRecorder({storeRevision: storeDocumentRevision}),
      );
      server = app.listen(0);
      await new Promise<void>((resolve, reject) => {
        server!.once('listening', () => resolve());
        server!.once('error', reject);
      });
      const address = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${address.port}`;

      await createBucket(BUCKET, undefined, {
        id: 'task12-ops',
        name: 'Task Twelve Ops',
      });
      await createBucket(OTHER_BUCKET, undefined, {
        id: 'task12-ops',
        name: 'Task Twelve Ops',
      });
      await createBucket(MOVE_BUCKET, undefined, {
        id: 'task12-ops',
        name: 'Task Twelve Ops',
      });
      await publishTemplate({
        bucket: BUCKET,
        createdBy: 'task12-ops',
        manifest: MANIFEST,
        scope: 'bucket',
      });
      await publishTemplate({
        bucket: BUCKET,
        createdBy: 'task12-ops',
        manifest: SCHEMA2_MANIFEST,
        scope: 'bucket',
      });
    });

    afterAll(async () => {
      if (hocuspocus !== undefined) {
        for (const live of [...hocuspocus.documents.values()]) {
          await hocuspocus.unloadDocument(live);
        }
      }
      if (server !== undefined) {
        await new Promise<void>((resolve, reject) => {
          server!.close((error) => (error ? reject(error) : resolve()));
        });
      }
      if (admin !== undefined) {
        if (createdDocumentIds.length > 0) {
          await admin.query(
            'DELETE FROM documents WHERE id = ANY($1::text[])',
            [createdDocumentIds],
          );
        }
        await admin.query(
          'DELETE FROM templates WHERE template_id = $1 AND version = $2',
          [TEMPLATE_ID, TEMPLATE_VERSION],
        );
        await admin.query(
          'DELETE FROM templates WHERE template_id = $1 AND version = $2',
          [SCHEMA2_TEMPLATE_ID, TEMPLATE_VERSION],
        );
        await admin.query(
          'DELETE FROM templates WHERE template_id = ANY($1::text[]) AND version = $2',
          [[SCHEMA3_TEMPLATE_ID, BAD_CHECK_TEMPLATE_ID], TEMPLATE_VERSION],
        );
        await admin.query(
          'DELETE FROM templates WHERE template_id = $1 AND version = $2',
          [YAML_TEMPLATE_ID, TEMPLATE_VERSION],
        );
        await deleteBucket(BUCKET).catch(() => undefined);
        await deleteBucket(OTHER_BUCKET).catch(() => undefined);
        await deleteBucket(MOVE_BUCKET).catch(() => undefined);

        // Zero leaked rows: the suite owns these unique names only.
        const leakedDocuments = await admin.query<{count: number}>(
          'SELECT count(*)::int AS count FROM documents WHERE bucket = ANY($1::text[])',
          [[BUCKET, OTHER_BUCKET, MOVE_BUCKET]],
        );
        const leakedTemplates = await admin.query<{count: number}>(
          'SELECT count(*)::int AS count FROM templates WHERE template_id = ANY($1::text[])',
          [[
            TEMPLATE_ID,
            SCHEMA2_TEMPLATE_ID,
            SCHEMA3_TEMPLATE_ID,
            BAD_CHECK_TEMPLATE_ID,
            YAML_TEMPLATE_ID,
          ]],
        );
        const leakedBuckets = await admin.query<{count: number}>(
          'SELECT count(*)::int AS count FROM buckets WHERE name = ANY($1::text[])',
          [[BUCKET, OTHER_BUCKET, MOVE_BUCKET]],
        );
        expect(leakedDocuments.rows[0]!.count).toBe(0);
        expect(leakedTemplates.rows[0]!.count).toBe(0);
        expect(leakedBuckets.rows[0]!.count).toBe(0);
        await admin.end();
      }
      await pool.end();
    });

    it('publishes, creates, submits, approves, and accepts with a pinned snapshot', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const reviewerToken = await tokenFor(REVIEWER.role, REVIEWER.name);
      const documentId = await createDocument('Controlled policy lifecycle');

      // The document is pinned to the exact published version and records
      // the author from the verified token, never a request field.
      const pinned = await admin!.query<{
        template_id: string;
        template_version: string;
        created_by: string;
        created_by_name: string;
        template_schema_version: number | null;
        workflow_id: string | null;
        workflow_version: number | null;
        digest_version: number;
      }>(
        `SELECT template_id, template_version, created_by, created_by_name,
                template_schema_version, workflow_id, workflow_version,
                digest_version
           FROM documents
          WHERE id = $1`,
        [documentId],
      );
      expect(pinned.rows[0]).toEqual({
        created_by: AUTHOR_ACTOR.id,
        created_by_name: AUTHOR.name,
        digest_version: 1,
        template_id: TEMPLATE_ID,
        template_schema_version: 1,
        template_version: TEMPLATE_VERSION,
        workflow_id: null,
        workflow_version: null,
      });

      const first = await requirements(documentId, authorToken);
      expect(first.template).toMatchObject({
        id: TEMPLATE_ID,
        version: TEMPLATE_VERSION,
      });
      expect(first.status).toBe('ready');
      expect(first.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(first.blocks).toHaveLength(MANIFEST.blocks.length);

      // Block ids and registry rows are the same instance: the registry is
      // not a parallel, independently generated set of identifiers.
      const registry = await admin!.query<TemplateBlockInstance & {
        block_id: string;
        position_key: string;
        block_type: string;
        ordinal: number;
        required: boolean;
      }>(
        `SELECT block_id, position_key, block_type, ordinal, required
           FROM document_blocks
          WHERE document_id = $1
          ORDER BY ordinal ASC, block_id ASC`,
        [documentId],
      );
      expect(registry.rows.map((row) => row.position_key)).toEqual([
        'purpose',
        'scope',
      ]);
      expect(registry.rows.map((row) => row.ordinal)).toEqual([0, 1]);
      expect(registry.rows.every((row) => row.required)).toBe(true);
      expect(registry.rows.map((row) => row.block_id).sort()).toEqual(
        first.blocks.map((block) => block.blockId).sort(),
      );
      for (const block of first.blocks) {
        expect(block.present).toBe(true);
        expect(block.tracked).toBe(true);
        expect(block.digest).toMatch(/^[0-9a-f]{64}$/);
      }

      // Digests are derived from live content, not stored once: two reads
      // agree and differ between blocks.
      const second = await requirements(documentId, authorToken);
      expect(second.manifestDigest).toBe(first.manifestDigest);
      expect(
        Object.fromEntries(
          second.blocks.map((block) => [block.blockId, block.digest]),
        ),
      ).toEqual(
        Object.fromEntries(
          first.blocks.map((block) => [block.blockId, block.digest]),
        ),
      );
      expect(blockByKey(first, 'purpose').digest).not.toBe(
        blockByKey(first, 'scope').digest,
      );

      // A stale manifest digest cannot submit, and writes no event.
      const staleSubmit = await submit(documentId, authorToken, 'feedface');
      expect(staleSubmit.status).toBe(409);
      expect(staleSubmit.body.code).toBe('DocumentChanged');
      expect(await statusEvents(documentId)).toEqual([]);

      const submitted = await submit(
        documentId,
        authorToken,
        first.manifestDigest,
      );
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);

      const submitEvents = await statusEvents(documentId);
      expect(submitEvents).toHaveLength(1);
      expect(submitEvents[0]).toMatchObject({
        event: 'submit',
        from_state: 'ready',
        to_state: 'submitted',
        transition_id: 'submit',
        workflow_id: 'flowdoc/single-review',
        workflow_version: 1,
        guard_results: {manifestDigest: true, submissionMet: true},
        decision_context: {
          templateId: TEMPLATE_ID,
          templateVersion: TEMPLATE_VERSION,
          workflowId: 'flowdoc/single-review',
          workflowVersion: 1,
          digestVersion: 1,
          actorRoles: {base: 'owner', named: []},
        },
      });

      // A stale block digest cannot approve, and writes no sign-off.
      const staleApprove = await approve(
        documentId,
        reviewerToken,
        blockByKey(first, 'purpose').blockId,
        'deadbeef',
      );
      expect(staleApprove.status).toBe(409);
      expect(staleApprove.body.code).toBe('BlockChanged');
      expect(await signoffCount(documentId)).toBe(0);

      const purpose = blockByKey(first, 'purpose');
      const scope = blockByKey(first, 'scope');
      for (const block of [purpose, scope]) {
        const result = await approve(
          documentId,
          reviewerToken,
          block.blockId,
          block.digest,
        );
        expect(result.status, JSON.stringify(result.body)).toBe(200);
      }
      expect(await signoffCount(documentId)).toBe(2);

      // A stale manifest digest cannot accept, and writes no event.
      const staleAccept = await accept(documentId, reviewerToken, 'cafebabe');
      expect(staleAccept.status).toBe(409);
      expect(staleAccept.body.code).toBe('DocumentChanged');
      expect((await statusEvents(documentId)).map((row) => row.event)).toEqual(
        ['submit'],
      );

      const accepted = await accept(
        documentId,
        reviewerToken,
        first.manifestDigest,
      );
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      const acceptEvent = (await statusEvents(documentId)).at(-1);
      expect(acceptEvent).toMatchObject({
        event: 'accept',
        from_state: 'submitted',
        to_state: 'accepted',
        transition_id: 'accept',
        workflow_id: 'flowdoc/single-review',
        workflow_version: 1,
        guard_results: {
          manifestDigest: true,
          submissionMet: true,
          acceptanceMet: true,
        },
        decision_context: {
          templateId: TEMPLATE_ID,
          templateVersion: TEMPLATE_VERSION,
          workflowId: 'flowdoc/single-review',
          workflowVersion: 1,
          digestVersion: 1,
          actorRoles: {base: 'reviewer', named: []},
        },
      });
      const snapshot = accepted.body.snapshot as {
        template: {id: string; version: string};
        manifestDigest: string;
        workflow: {id: string; version: number};
        digestVersion: number;
        policyHash: string;
        checkVersions: Array<{kind: string; version: number}>;
        sections: Array<{key: string; ordinal: number; blocks: string[]}>;
        locks: unknown[];
        blocks: Array<{
          blockId: string;
          type: string;
          required: boolean;
          digest: string;
        }>;
        signoffs: Array<{
          blockId: string;
          decision: string;
          reviewerId: string;
          contentDigest: string;
        }>;
        blockingThreadIds: string[];
        checks: unknown[];
        acceptedAt: string;
      };
      expect(snapshot.template).toEqual({
        id: TEMPLATE_ID,
        version: TEMPLATE_VERSION,
      });
      expect(snapshot.manifestDigest).toBe(first.manifestDigest);
      expect(snapshot.workflow).toEqual({
        id: 'flowdoc/single-review',
        version: 1,
      });
      expect(snapshot.digestVersion).toBe(1);
      expect(snapshot.policyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(snapshot.checkVersions).toEqual([]);
      expect(snapshot.sections).toEqual([]);
      expect(snapshot.locks).toEqual([]);
      expect(snapshot.blocks).toHaveLength(first.blocks.length);
      expect(snapshot.blocks.map((block) => block.blockId)).toEqual(
        first.blocks.map((block) => block.blockId),
      );
      for (const block of snapshot.blocks) {
        const projected = first.blocks.find(
          (candidate) => candidate.blockId === block.blockId,
        )!;
        expect(block).toMatchObject({
          digest: projected.digest,
          required: projected.required,
          type: projected.blockType,
        });
      }
      expect(snapshot.signoffs).toHaveLength(2);
      expect(
        Object.fromEntries(
          snapshot.signoffs.map((signoff) => [
            signoff.blockId,
            {
              contentDigest: signoff.contentDigest,
              decision: signoff.decision,
              reviewerId: signoff.reviewerId,
            },
          ]),
        ),
      ).toEqual(
        Object.fromEntries(
          first.blocks.map((block) => [
            block.blockId,
            {
              contentDigest: block.digest,
              decision: 'approved',
              reviewerId: REVIEWER_ACTOR.id,
            },
          ]),
        ),
      );
      expect(snapshot.blockingThreadIds).toEqual([]);
      expect(snapshot.checks).toEqual([]);
      expect(Number.isNaN(Date.parse(snapshot.acceptedAt))).toBe(false);

      const after = await requirements(documentId, authorToken);
      expect(after.status).toBe('accepted');
      expect(after.summary).toMatchObject({
        requiredApproved: 2,
        requiredMet: 2,
        requiredTotal: 2,
        submissionMet: true,
      });
      expect((await statusEvents(documentId)).map((row) => row.event)).toEqual(
        ['submit', 'accept'],
      );
    });

    it('persists schema-2 sections, workflow stamps, and initial lock state', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const created = await request(`/api/buckets/${BUCKET}/documents`, {
        body: {
          templateId: SCHEMA2_TEMPLATE_ID,
          templateVersion: TEMPLATE_VERSION,
          title: 'Sectioned policy',
        },
        method: 'POST',
        token: authorToken,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const documentId = String(created.body.id);
      createdDocumentIds.push(documentId);

      const document = await admin!.query<{
        template_id: string;
        template_schema_version: number | null;
        workflow_id: string | null;
        workflow_version: number | null;
        digest_version: number;
      }>(
        `SELECT template_id, template_schema_version, workflow_id,
                workflow_version, digest_version
           FROM documents
          WHERE id = $1`,
        [documentId],
      );
      expect(document.rows[0]).toEqual({
        digest_version: 2,
        template_id: SCHEMA2_TEMPLATE_ID,
        template_schema_version: 2,
        workflow_id: 'flowdoc/single-review',
        workflow_version: 1,
      });

      const sections = await admin!.query<{
        section_key: string;
        ordinal: number;
        label: unknown;
        instructions: unknown;
        lock_override_roles: unknown;
      }>(
        `SELECT section_key, ordinal, label, instructions, lock_override_roles
           FROM document_sections
          WHERE document_id = $1
          ORDER BY ordinal ASC`,
        [documentId],
      );
      expect(sections.rows).toEqual([
        {
          instructions: {en: 'Budget, assumptions, and financial risks.'},
          label: {en: 'Finance'},
          lock_override_roles: ['finance-reviewer'],
          ordinal: 0,
          section_key: 'finance',
        },
        {
          instructions: {en: 'Jurisdiction, obligations, and approvals.'},
          label: {en: 'Legal'},
          lock_override_roles: null,
          ordinal: 1,
          section_key: 'legal',
        },
      ]);

      const blocks = await admin!.query<{
        position_key: string;
        section_key: string | null;
        ordinal: number;
        readonly: boolean;
        locked: boolean;
      }>(
        `SELECT position_key, section_key, ordinal, readonly, locked
           FROM document_blocks
          WHERE document_id = $1
          ORDER BY position_key ASC`,
        [documentId],
      );
      expect(blocks.rows).toEqual([
        {
          locked: false,
          ordinal: 1,
          position_key: 'assumptions',
          readonly: false,
          section_key: 'finance',
        },
        {
          locked: true,
          ordinal: 0,
          position_key: 'budget',
          readonly: true,
          section_key: 'finance',
        },
        {
          locked: false,
          ordinal: 0,
          position_key: 'jurisdiction',
          readonly: false,
          section_key: 'legal',
        },
      ]);

      // The seeded rows are the ones the live build produced: three blocks
      // across two sections, with the readonly table already locked.
      expect(blocks.rows).toHaveLength(3);
    });

    it('unlocks and re-locks a readonly block with an audit trail', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const financeToken = await tokenForRoles('commenter', 'Amina', {
        [SCHEMA2_TEMPLATE_ID]: ['finance-reviewer'],
      });
      const commenterToken = await tokenFor('commenter', 'Cam Commenter');
      const documentId = await createSectionedDocument('Locked clause');
      const projection = await requirements(documentId, authorToken);
      const budget = blockByKey(projection, 'budget');
      const assumptions = blockByKey(projection, 'assumptions');

      const lockPath = `/api/documents/${documentId}/blocks/${budget.blockId}/lock`;

      // A commenter without the override role may read but not unlock.
      const denied = await request(lockPath, {
        body: {locked: false},
        method: 'POST',
        token: commenterToken,
      });
      expect(denied.status, JSON.stringify(denied.body)).toBe(403);
      expect(denied.body.code).toBe('UnlockDenied');

      // The body is validated before any write.
      const invalid = await request(lockPath, {
        body: {locked: 'yes'},
        method: 'POST',
        token: financeToken,
      });
      expect(invalid.status).toBe(422);
      expect(invalid.body.code).toBe('InvalidLock');

      // An unknown block is a 404 and a non-readonly block is a 409.
      const unknown = await request(
        `/api/documents/${documentId}/blocks/block-missing/lock`,
        {body: {locked: false}, method: 'POST', token: financeToken},
      );
      expect(unknown.status).toBe(404);
      expect(unknown.body.code).toBe('BlockNotFound');

      const notReadonly = await request(
        `/api/documents/${documentId}/blocks/${assumptions.blockId}/lock`,
        {body: {locked: true}, method: 'POST', token: financeToken},
      );
      expect(notReadonly.status).toBe(409);
      expect(notReadonly.body.code).toBe('NotReadonly');

      // The section override role unlocks document-wide and writes the event.
      const unlocked = await request(lockPath, {
        body: {locked: false, reason: 'Finance signed off'},
        method: 'POST',
        token: financeToken,
      });
      expect(unlocked.status, JSON.stringify(unlocked.body)).toBe(200);
      expect(unlocked.body).toMatchObject({
        blockId: budget.blockId,
        event: {
          action: 'unlock',
          actorName: 'Amina',
          reason: 'Finance signed off',
        },
        locked: false,
      });

      const afterUnlock = await admin!.query<{
        locked: boolean;
        action: string;
        actor_name: string;
        reason: string | null;
      }>(
        `SELECT b.locked, e.action, e.actor_name, e.reason
           FROM document_blocks b
           LEFT JOIN document_block_lock_events e
             ON e.document_id = b.document_id AND e.block_id = b.block_id
          WHERE b.document_id = $1 AND b.block_id = $2
          ORDER BY e.seq ASC`,
        [documentId, budget.blockId],
      );
      expect(afterUnlock.rows).toEqual([
        {
          action: 'unlock',
          actor_name: 'Amina',
          locked: false,
          reason: 'Finance signed off',
        },
      ]);

      // Unlocking again is a no-op with no second event.
      const noop = await request(lockPath, {
        body: {locked: false},
        method: 'POST',
        token: financeToken,
      });
      expect(noop.status).toBe(200);
      expect(noop.body.event).toBeUndefined();

      // The owner can re-lock; the event history survives the state change.
      const relocked = await request(lockPath, {
        body: {locked: true, reason: 'Re-closing the clause'},
        method: 'POST',
        token: authorToken,
      });
      expect(relocked.status, JSON.stringify(relocked.body)).toBe(200);
      expect(relocked.body).toMatchObject({
        event: {
          action: 'lock',
          actorName: AUTHOR.name,
          reason: 'Re-closing the clause',
        },
        locked: true,
      });

      const events = await admin!.query<{
        action: string;
        actor_name: string;
        reason: string | null;
      }>(
        `SELECT action, actor_name, reason
           FROM document_block_lock_events
          WHERE document_id = $1 AND block_id = $2
          ORDER BY seq ASC`,
        [documentId, budget.blockId],
      );
      expect(events.rows).toEqual([
        {
          action: 'unlock',
          actor_name: 'Amina',
          reason: 'Finance signed off',
        },
        {
          action: 'lock',
          actor_name: AUTHOR.name,
          reason: 'Re-closing the clause',
        },
      ]);
    });

    it('projects section status, section capabilities, and lock evidence', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const reviewerToken = await tokenFor(REVIEWER.role, REVIEWER.name);
      const financeToken = await tokenForRoles('commenter', 'Amina', {
        [SCHEMA2_TEMPLATE_ID]: ['finance-reviewer'],
      });
      const commenterToken = await tokenFor('commenter', 'Cam Commenter');
      const documentId = await createSectionedDocument('Sectioned projection');

      const authorProjection = await requirements(documentId, authorToken);
      expect(authorProjection.sections.map((section) => section.key)).toEqual([
        'finance',
        'legal',
      ]);
      expect(authorProjection.sections[0]).toMatchObject({
        instructions: {en: 'Budget, assumptions, and financial risks.'},
        label: {en: 'Finance'},
        ordinal: 0,
        // The template seeds one body row, so the required budget is already
        // filled at creation even though the table is locked.
        requiredMet: 1,
        requiredTotal: 1,
        status: 'draft',
      });
      expect(authorProjection.workflow).toEqual({
        id: 'flowdoc/single-review',
        state: 'ready',
        version: 1,
      });
      expect(authorProjection.digestVersion).toBe(2);
      // R13: section ordinal from document_sections, then block ordinal.
      expect(authorProjection.blocks.map((block) => block.key)).toEqual([
        'budget',
        'assumptions',
        'jurisdiction',
      ]);
      expect(blockByKey(authorProjection, 'budget')).toMatchObject({
        canUnlock: true,
        locked: true,
        readonly: true,
        sectionKey: 'finance',
      });

      const financeProjection = await requirements(documentId, financeToken);
      expect(
        financeProjection.sections.find((section) => section.key === 'finance')
          ?.capabilities,
      ).toEqual({comment: true, read: true, review: false, write: true});
      expect(
        financeProjection.sections.find((section) => section.key === 'legal')
          ?.capabilities,
      ).toEqual({comment: true, read: true, review: false, write: false});
      expect(blockByKey(financeProjection, 'budget').allowedActions).toContain(
        'unlock',
      );

      const commenterProjection = await requirements(
        documentId,
        commenterToken,
      );
      expect(blockByKey(commenterProjection, 'budget')).toMatchObject({
        canUnlock: false,
        locked: true,
        readonly: true,
      });
      expect(
        blockByKey(commenterProjection, 'budget').allowedActions,
      ).not.toContain('unlock');
      expect(
        commenterProjection.reasons.some(
          (reason) => reason.code === 'UnlockDenied',
        ),
      ).toBe(false);

      // Append a second body row to exercise the live table path; the seeded
      // row already satisfies the required block.
      await withLiveDocument(
        requireHarness().hocuspocus,
        documentId,
        ({editor, transact}) =>
          transact(() => {
            editor.update(
              () => {
                const node = $getBlockById(
                  blockByKey(authorProjection, 'budget').blockId,
                );
                if (node === null || !$isTableNode(node)) {
                  throw new Error('budget table is missing');
                }
                const row = $createTableRowNode();
                for (const text of ['Platform', '120000']) {
                  const cell = $createTableCellNode();
                  cell.append(
                    $createParagraphNode().append($createTextNode(text)),
                  );
                  row.append(cell);
                }
                node.append(row);
              },
              {discrete: true},
            );
          }),
      );

      const ready = await requirements(documentId, authorToken);
      expect(
        ready.sections.find((section) => section.key === 'finance'),
      ).toMatchObject({requiredMet: 1, requiredTotal: 1});

      const submitted = await submit(
        documentId,
        authorToken,
        ready.manifestDigest,
      );
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
      const inReview = await requirements(documentId, reviewerToken);
      expect(inReview.status).toBe('submitted');
      expect(inReview.sections.map((section) => section.status)).toEqual([
        'in_review',
        'in_review',
      ]);

      await approveAllRequired(documentId, inReview, reviewerToken);
      const budget = blockByKey(inReview, 'budget');
      const unlock = await request(
        `/api/documents/${documentId}/blocks/${budget.blockId}/lock`,
        {
          body: {locked: false, reason: 'Finance signed off'},
          method: 'POST',
          token: financeToken,
        },
      );
      expect(unlock.status, JSON.stringify(unlock.body)).toBe(200);

      const accepted = await accept(
        documentId,
        reviewerToken,
        ready.manifestDigest,
      );
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      const snapshot = accepted.body.snapshot as {
        workflow: {id: string; version: number};
        digestVersion: number;
        policyHash: string;
        checkVersions: Array<{kind: string; version: number}>;
        sections: Array<{key: string; ordinal: number; blocks: string[]}>;
        locks: Array<{
          blockId: string;
          readonly: boolean;
          locked: boolean;
          lastEvent: {action: string; actorName: string; reason: string | null};
        }>;
      };

      const template = await admin!.query<{manifest_hash: string}>(
        `SELECT manifest_hash
           FROM templates
          WHERE template_id = $1 AND version = $2`,
        [SCHEMA2_TEMPLATE_ID, TEMPLATE_VERSION],
      );
      expect(snapshot.policyHash).toBe(template.rows[0]!.manifest_hash);
      expect(snapshot.workflow).toEqual({
        id: 'flowdoc/single-review',
        version: 1,
      });
      expect(snapshot.digestVersion).toBe(2);
      expect(snapshot.checkVersions).toEqual([]);
      expect(snapshot.sections).toEqual([
        {
          blocks: [
            blockByKey(inReview, 'budget').blockId,
            blockByKey(inReview, 'assumptions').blockId,
          ],
          key: 'finance',
          ordinal: 0,
        },
        {
          blocks: [blockByKey(inReview, 'jurisdiction').blockId],
          key: 'legal',
          ordinal: 1,
        },
      ]);
      expect(snapshot.locks).toEqual([
        expect.objectContaining({
          blockId: budget.blockId,
          lastEvent: expect.objectContaining({
            action: 'unlock',
            actorName: 'Amina',
            reason: 'Finance signed off',
          }),
          locked: false,
          readonly: true,
        }),
      ]);
    });

    it('fails closed on an unknown pinned workflow before writing an event', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Unknown workflow');
      const projection = await requirements(documentId, authorToken);

      // Simulate a document pinned by a newer server to a definition this
      // build does not know. The transition must refuse, not fall back.
      await admin!.query(
        `UPDATE documents
            SET workflow_id = $2, workflow_version = $3
          WHERE id = $1`,
        [documentId, 'flowdoc/retired-review', 7],
      );
      const before = (await statusEvents(documentId)).length;

      const result = await submit(
        documentId,
        authorToken,
        projection.manifestDigest,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(409);
      expect(result.body.code).toBe('UnsupportedDefinition');
      expect(result.body.details).toMatchObject({
        workflowId: 'flowdoc/retired-review',
        workflowVersion: 7,
      });
      expect(await statusEvents(documentId)).toHaveLength(before);
    });

    it('digests a schema-2 document by its live section structure', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Sectioned digest');
      const before = await requirements(documentId, authorToken);
      const requiredByBlockId = new Map(
        before.blocks.map((block) => [block.blockId, block.required]),
      );
      const beforeLive = await projectDocument(
        requireHarness().hocuspocus,
        documentId,
        new Map(),
      );
      expect(beforeLive.sections?.map((section) => section.key)).toEqual([
        'finance',
        'legal',
      ]);

      // The persisted digest_version selects the schema-2 preimage; the same
      // live blocks hashed as schema 1 would be a different value.
      const asSchemaOne = manifestDigestForDocument({
        templateId: SCHEMA2_TEMPLATE_ID,
        templateVersion: TEMPLATE_VERSION,
        digestVersion: 1,
        sections: null,
        blocks: beforeLive.blocks,
        requiredByBlockId,
      });
      expect(before.manifestDigest).not.toBe(asSchemaOne);
      expect(
        manifestDigestForDocument({
          templateId: SCHEMA2_TEMPLATE_ID,
          templateVersion: TEMPLATE_VERSION,
          digestVersion: 2,
          sections: beforeLive.sections,
          blocks: beforeLive.blocks,
          requiredByBlockId,
        }),
      ).toBe(before.manifestDigest);

      // Move `assumptions` from the end of finance to the start of legal. The
      // flattened block order is unchanged, so only the section binding can
      // make the digest differ.
      const assumptions = blockByKey(before, 'assumptions');
      const flatOrder = beforeLive.blocks.map((block) => block.blockId);
      await withLiveDocument(
        requireHarness().hocuspocus,
        documentId,
        ({editor, transact}) =>
          transact(() => {
            editor.update(
              () => {
                const node = $getBlockById(assumptions.blockId);
                if (node === null) {
                  throw new Error('assumptions block is missing');
                }
                const legal = $getRoot()
                  .getChildren()
                  .find(
                    (child) =>
                      $isSectionNode(child) &&
                      child.getSectionKey() === 'legal',
                  );
                if (legal === undefined || !$isSectionNode(legal)) {
                  throw new Error('legal section is missing');
                }
                node.remove();
                const first = legal.getFirstChild();
                if (first === null) {
                  legal.append(node);
                } else {
                  first.insertBefore(node);
                }
              },
              {discrete: true},
            );
          }),
      );

      const after = await requirements(documentId, authorToken);
      const afterLive = await projectDocument(
        requireHarness().hocuspocus,
        documentId,
        new Map(),
      );
      expect(afterLive.blocks.map((block) => block.blockId)).toEqual(flatOrder);
      expect(afterLive.sections?.map((section) => section.key)).toEqual([
        'finance',
        'legal',
      ]);
      expect(
        afterLive.sections?.find((section) => section.key === 'legal')?.blocks,
      ).toHaveLength(2);
      expect(after.manifestDigest).not.toBe(before.manifestDigest);
    });

    it('restores a deleted schema-2 block inside its live section', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Sectioned restore');
      const before = await requirements(documentId, authorToken);
      const budget = blockByKey(before, 'budget');
      const assumptions = blockByKey(before, 'assumptions');

      const deleted = await request(
        `/api/documents/${documentId}/blocks/${assumptions.blockId}`,
        {method: 'DELETE', token: authorToken},
      );
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(204);

      const restored = await request(
        `/api/documents/${documentId}/blocks/${assumptions.blockId}/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
      expect(restored.body).toEqual({blockId: assumptions.blockId});

      const live = await projectDocument(
        requireHarness().hocuspocus,
        documentId,
        new Map(),
      );
      const finance = live.sections?.find(
        (section) => section.key === 'finance',
      );
      expect(finance?.blocks.map((block) => block.blockId)).toEqual([
        budget.blockId,
        assumptions.blockId,
      ]);
      const after = await requirements(documentId, authorToken);
      expect(blockByKey(after, 'assumptions')).toMatchObject({
        present: true,
        blockId: assumptions.blockId,
      });
    });

    it('returns a controlled error when a restored block has no live section', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument(
        'Sectioned missing section',
      );
      const before = await requirements(documentId, authorToken);
      const jurisdiction = blockByKey(before, 'jurisdiction');

      const deleted = await request(
        `/api/documents/${documentId}/blocks/${jurisdiction.blockId}`,
        {method: 'DELETE', token: authorToken},
      );
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(204);

      // Simulate a corrupt live tree: the registry still pins `legal`, but
      // the wrapper is gone. Restore must report the missing section, not 500.
      await withLiveDocument(
        requireHarness().hocuspocus,
        documentId,
        ({editor, transact}) =>
          transact(() => {
            editor.update(
              () => {
                const legal = $getRoot()
                  .getChildren()
                  .find(
                    (child) =>
                      $isSectionNode(child) &&
                      child.getSectionKey() === 'legal',
                  );
                legal?.remove();
              },
              {discrete: true},
            );
          }),
      );

      const restored = await request(
        `/api/documents/${documentId}/blocks/${jurisdiction.blockId}/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(restored.status, JSON.stringify(restored.body)).toBe(409);
      expect(restored.body.code).toBe('SectionMissing');
    });

    it('returns 409 when a schema-2 document loses its live section structure', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Sectioned flat tree');

      // The live tree is authoritative: removing every section leaves a
      // schema-2 document whose digest cannot be computed. That must stay a
      // controlled 409 on both the read and the write path, never a 500.
      await withLiveDocument(
        requireHarness().hocuspocus,
        documentId,
        ({editor, transact}) =>
          transact(() => {
            editor.update(
              () => {
                $getRoot().clear();
              },
              {discrete: true},
            );
          }),
      );

      const projection = await request(
        `/api/documents/${documentId}/requirements`,
        {token: authorToken},
      );
      expect(projection.status, JSON.stringify(projection.body)).toBe(409);
      expect(projection.body.code).toBe('SectionStructureMissing');

      const submitted = await submit(documentId, authorToken, 'feedface');
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(409);
      expect(submitted.body.code).toBe('SectionStructureMissing');
    });

    it('restores a deleted required block at the registry position with the same id', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createDocument('Restore required block');

      const before = await requirements(documentId, authorToken);
      expect(before.status).toBe('ready');
      const scope = blockByKey(before, 'scope');
      expect(scope.present).toBe(true);

      const deleted = await request(
        `/api/documents/${documentId}/blocks/${scope.blockId}`,
        {method: 'DELETE', token: authorToken},
      );
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(204);

      const missing = await requirements(documentId, authorToken);
      expect(missing.status).not.toBe('ready');
      expect(blockByKey(missing, 'scope')).toMatchObject({
        present: false,
        digest: '',
        allowedActions: ['restore'],
      });

      const restored = await request(
        `/api/documents/${documentId}/blocks/${scope.blockId}/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
      expect(restored.body).toEqual({blockId: scope.blockId});

      const alreadyPresent = await request(
        `/api/documents/${documentId}/blocks/${scope.blockId}/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(alreadyPresent.status).toBe(409);
      expect(alreadyPresent.body.code).toBe('BlockAlreadyPresent');

      const untracked = await request(
        `/api/documents/${documentId}/blocks/not-a-tracked-block/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(untracked.status).toBe(404);
      expect(untracked.body.code).toBe('BlockNotFound');

      const after = await requirements(documentId, authorToken);
      expect(after.status).toBe('ready');
      expect(blockByKey(after, 'scope')).toMatchObject({
        blockId: scope.blockId,
        present: true,
        status: 'draft',
      });
      expect(after.blocks.map((block) => block.blockId)).toEqual(
        before.blocks.map((block) => block.blockId),
      );

      // Live content is re-seeded and the registry was never rewritten.
      const live = await request(`/api/documents/${documentId}/blocks`, {
        token: authorToken,
      });
      expect(live.status).toBe(200);
      const liveScope = (live.body.blocks as Array<{
        id: string;
        text: string;
      }>).find((block) => block.id === scope.blockId);
      expect(liveScope?.text).toBe(
        'This policy covers the controlled process.',
      );
      const registry = await admin!.query<{block_id: string}>(
        `SELECT block_id FROM document_blocks
          WHERE document_id = $1
          ORDER BY ordinal ASC`,
        [documentId],
      );
      expect(registry.rows.map((row) => row.block_id)).toEqual(
        before.blocks.map((block) => block.blockId),
      );
    });

    it('keeps an accepted document reopened after an edit is reverted', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const reviewerToken = await tokenFor(REVIEWER.role, REVIEWER.name);
      const documentId = await createDocument('Revert after acceptance');
      const projection = await requirements(documentId, authorToken);
      expect(
        (await submit(documentId, authorToken, projection.manifestDigest))
          .status,
      ).toBe(200);
      await approveAllRequired(documentId, projection, reviewerToken);
      const accepted = await accept(
        documentId,
        reviewerToken,
        projection.manifestDigest,
      );
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      expect((await requirements(documentId, authorToken)).status).toBe(
        'accepted',
      );

      const scope = blockByKey(projection, 'scope');
      const original = await request(
        `/api/documents/${documentId}/blocks/${scope.blockId}/markdown`,
        {token: authorToken},
      );
      expect(original.status).toBe(200);
      const originalMarkdown = String(original.body.markdown);

      const edited = await request(
        `/api/documents/${documentId}/blocks/${scope.blockId}/markdown`,
        {
          body: {markdown: 'Edited after acceptance.'},
          method: 'PUT',
          token: authorToken,
        },
      );
      expect(edited.status).toBe(200);
      const reopened = await requirements(documentId, authorToken);
      expect(reopened.status).toBe('reopened');

      const reverted = await request(
        `/api/documents/${documentId}/blocks/${scope.blockId}/markdown`,
        {
          body: {markdown: originalMarkdown},
          method: 'PUT',
          token: authorToken,
        },
      );
      expect(reverted.status).toBe(200);
      const afterRevert = await requirements(documentId, authorToken);
      expect(afterRevert.manifestDigest).toBe(projection.manifestDigest);
      expect(afterRevert.status).toBe('reopened');

      const invalidated = await admin!.query<{
        acceptance_invalidated_at: Date | null;
      }>(
        `SELECT acceptance_invalidated_at FROM documents WHERE id = $1`,
        [documentId],
      );
      expect(invalidated.rows[0]!.acceptance_invalidated_at).not.toBeNull();
    });

    it('refuses to delete a bucket that still owns templates', async () => {
      await expect(deleteBucket(BUCKET)).rejects.toMatchObject({
        status: 409,
        code: 'BucketNotEmpty',
      });
      const still = await admin!.query<{count: number}>(
        `SELECT count(*)::int AS count FROM templates
          WHERE template_id = $1`,
        [TEMPLATE_ID],
      );
      expect(still.rows[0]!.count).toBe(1);
    });

    it('keeps a moved document pinned to its template across buckets', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createDocument('Moved pinned document');
      const before = await requirements(documentId, authorToken);
      const key = `moved/${SUFFIX}`;

      // The dev wildcard has owner/admin scope on both buckets.
      const moved = await request(`/api/documents/${documentId}/move`, {
        body: {bucket: MOVE_BUCKET, key},
        method: 'POST',
      });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect(moved.body.bucket).toBe(MOVE_BUCKET);

      const otherToken = await tokenFor(
        AUTHOR.role,
        AUTHOR.name,
        MOVE_BUCKET,
      );
      const after = await requirements(documentId, otherToken);
      expect(after.template).toMatchObject({
        id: TEMPLATE_ID,
        version: TEMPLATE_VERSION,
      });
      expect(after.manifestDigest).toBe(before.manifestDigest);
      expect(after.status).toBe('ready');
    });

    it('returns 404 when a template is used from another bucket', async () => {
      const otherToken = await tokenFor(AUTHOR.role, AUTHOR.name, OTHER_BUCKET);

      const create = await request(
        `/api/buckets/${OTHER_BUCKET}/documents`,
        {
          body: {
            templateId: TEMPLATE_ID,
            templateVersion: TEMPLATE_VERSION,
            title: 'Cross bucket attempt',
          },
          method: 'POST',
          token: otherToken,
        },
      );
      expect(create.status).toBe(404);
      expect(create.body.code).toBe('TemplateNotFound');

      // No document row leaked into the other bucket.
      const leaked = await admin!.query<{count: number}>(
        'SELECT count(*)::int AS count FROM documents WHERE bucket = $1',
        [OTHER_BUCKET],
      );
      expect(leaked.rows[0]!.count).toBe(0);

      const foreignRead = await request(
        `/api/templates/${TEMPLATE_ID}/versions/${TEMPLATE_VERSION}`,
        {token: otherToken},
      );
      expect(foreignRead.status).toBe(404);
      expect(foreignRead.body.code).toBe('TemplateNotFound');

      const ownerRead = await request(
        `/api/templates/${TEMPLATE_ID}/versions/${TEMPLATE_VERSION}`,
        {token: await tokenFor(AUTHOR.role, AUTHOR.name)},
      );
      expect(ownerRead.status).toBe(200);
      expect(ownerRead.body.manifest.blocks).toHaveLength(
        MANIFEST.blocks.length,
      );
    });

    it('rejects author self-approval and self-acceptance with 403', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createDocument('Self approval attempt');
      const projection = await requirements(documentId, authorToken);
      const submitted = await submit(
        documentId,
        authorToken,
        projection.manifestDigest,
      );
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);

      const purpose = blockByKey(projection, 'purpose');
      const selfApprove = await approve(
        documentId,
        authorToken,
        purpose.blockId,
        purpose.digest,
      );
      expect(selfApprove.status).toBe(403);
      expect(selfApprove.body.code).toBe('SelfApproval');
      expect(await signoffCount(documentId)).toBe(0);

      const selfAccept = await accept(
        documentId,
        authorToken,
        projection.manifestDigest,
      );
      expect(selfAccept.status).toBe(403);
      expect(selfAccept.body.code).toBe('SelfApproval');
      expect((await statusEvents(documentId)).map((row) => row.event)).toEqual(
        ['submit'],
      );

      // The projection also withholds the actions for the author.
      const forAuthor = await requirements(documentId, authorToken);
      expect(forAuthor.allowedActions).not.toContain('accept');
      for (const block of forAuthor.blocks) {
        expect(block.allowedActions).not.toContain('approve');
      }
    });

    it('reopens on a blocking comment after acceptance and stays reopened after resolution', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const reviewerToken = await tokenFor(REVIEWER.role, REVIEWER.name);
      const documentId = await createDocument('Blocking comment reopen');
      const projection = await requirements(documentId, authorToken);
      expect(
        (await submit(documentId, authorToken, projection.manifestDigest))
          .status,
      ).toBe(200);
      await approveAllRequired(documentId, projection, reviewerToken);
      const accepted = await accept(
        documentId,
        reviewerToken,
        projection.manifestDigest,
      );
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      expect((await requirements(documentId, authorToken)).status).toBe(
        'accepted',
      );

      const thread = await request(`/api/documents/${documentId}/comments`, {
        body: {
          body: 'This needs legal review before acceptance.',
          quote: 'This policy covers',
        },
        method: 'POST',
        token: reviewerToken,
      });
      expect(thread.status, JSON.stringify(thread.body)).toBe(201);
      const threadId = String(thread.body.thread.id);

      // Marking the thread blocking is itself a review assertion that the
      // accepted document is no longer approved.
      const blocking = await request(
        `/api/documents/${documentId}/comments/${threadId}/blocking`,
        {
          body: {blocking: true, reason: 'Legal review required'},
          method: 'POST',
          token: reviewerToken,
        },
      );
      expect(blocking.status, JSON.stringify(blocking.body)).toBe(200);
      expect(blocking.body.thread.blocking).toBe(true);

      const reopenedEvents = await statusEvents(documentId);
      expect(reopenedEvents.map((row) => row.event)).toEqual([
        'submit',
        'accept',
        'reopen',
      ]);
      expect(reopenedEvents[2]).toMatchObject({
        actor_id: REVIEWER_ACTOR.id,
        reason: 'Legal review required',
        from_state: 'accepted',
        to_state: 'reopened',
        transition_id: 'reopen',
        workflow_id: 'flowdoc/single-review',
        workflow_version: 1,
        guard_results: {},
        decision_context: {
          templateId: TEMPLATE_ID,
          templateVersion: TEMPLATE_VERSION,
          workflowId: 'flowdoc/single-review',
          workflowVersion: 1,
          digestVersion: 1,
          actorRoles: {base: 'reviewer', named: []},
        },
      });
      const reopened = await requirements(documentId, authorToken);
      expect(reopened.status).toBe('reopened');
      expect(reopened.summary.blockingComments).toBe(1);

      // Resolving clears the blocker but cannot restore acceptance.
      const resolved = await request(
        `/api/documents/${documentId}/comments/${threadId}`,
        {
          body: {resolved: true},
          method: 'PATCH',
          token: reviewerToken,
        },
      );
      expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
      expect(resolved.body.thread).toMatchObject({
        blocking: false,
        resolved: true,
      });
      expect((await statusEvents(documentId)).map((row) => row.event)).toEqual(
        ['submit', 'accept', 'reopen'],
      );
      const afterResolve = await requirements(documentId, authorToken);
      expect(afterResolve.status).toBe('reopened');
      expect(afterResolve.summary.blockingComments).toBe(0);
      expect(afterResolve.allowedActions).not.toContain('accept');

      // Accept without a fresh submit is not a legal transition.
      const prematureAccept = await accept(
        documentId,
        reviewerToken,
        afterResolve.manifestDigest,
      );
      expect(prematureAccept.status).toBe(409);
      expect(prematureAccept.body.code).toBe('NotSubmitted');
      expect((await statusEvents(documentId)).map((row) => row.event)).toEqual(
        ['submit', 'accept', 'reopen'],
      );

      // A new submit + accept is the only path forward.
      const resubmitted = await submit(
        documentId,
        authorToken,
        afterResolve.manifestDigest,
      );
      expect(resubmitted.status, JSON.stringify(resubmitted.body)).toBe(200);
      const reaccepted = await accept(
        documentId,
        reviewerToken,
        afterResolve.manifestDigest,
      );
      expect(reaccepted.status, JSON.stringify(reaccepted.body)).toBe(200);
      expect((await statusEvents(documentId)).map((row) => row.event)).toEqual(
        ['submit', 'accept', 'reopen', 'submit', 'accept'],
      );
      expect((await requirements(documentId, authorToken)).status).toBe(
        'accepted',
      );
    });

    it('serializes concurrent decisions to exactly one current sign-off', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const reviewerToken = await tokenFor(REVIEWER.role, REVIEWER.name);
      const secondToken = await tokenFor(
        SECOND_REVIEWER.role,
        SECOND_REVIEWER.name,
      );

      // Two independent reviewers approve the same block concurrently.
      const documentId = await createDocument('Concurrent approvals');
      const projection = await requirements(documentId, authorToken);
      expect(
        (await submit(documentId, authorToken, projection.manifestDigest))
          .status,
      ).toBe(200);
      const purpose = blockByKey(projection, 'purpose');
      const [firstApproval, secondApproval] = await Promise.all([
        approve(documentId, reviewerToken, purpose.blockId, purpose.digest),
        approve(documentId, secondToken, purpose.blockId, purpose.digest),
      ]);
      expect(firstApproval.status, JSON.stringify(firstApproval.body)).toBe(200);
      expect(secondApproval.status, JSON.stringify(secondApproval.body)).toBe(
        200,
      );

      const signoffs = await admin!.query<{
        id: string;
        reviewer_id: string;
        decision: string;
        content_digest: string;
      }>(
        `SELECT id, reviewer_id, decision, content_digest
           FROM document_block_signoffs
          WHERE document_id = $1 AND block_id = $2
          ORDER BY created_at ASC, id ASC`,
        [documentId, purpose.blockId],
      );
      expect(signoffs.rows).toHaveLength(2);
      expect(signoffs.rows.map((row) => row.reviewer_id).sort()).toEqual(
        [REVIEWER_ACTOR.id, SECOND_REVIEWER_ACTOR.id].sort(),
      );
      const afterApprovals = await requirements(documentId, authorToken);
      expect(blockByKey(afterApprovals, 'purpose').status).toBe('approved');
      expect(afterApprovals.summary.requiredApproved).toBe(1);

      // An approval racing a change request keeps append-only history, but
      // the projection reads exactly the latest (created_at, id) decision.
      const conflictId = await createDocument('Concurrent conflict');
      const conflictProjection = await requirements(conflictId, authorToken);
      expect(
        (
          await submit(
            conflictId,
            authorToken,
            conflictProjection.manifestDigest,
          )
        ).status,
      ).toBe(200);
      const conflictPurpose = blockByKey(conflictProjection, 'purpose');
      const [approved, changesRequested] = await Promise.all([
        approve(
          conflictId,
          reviewerToken,
          conflictPurpose.blockId,
          conflictPurpose.digest,
        ),
        approve(
          conflictId,
          secondToken,
          conflictPurpose.blockId,
          conflictPurpose.digest,
          'changes_requested',
        ),
      ]);
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect(changesRequested.status, JSON.stringify(changesRequested.body)).toBe(
        200,
      );

      const conflictRows = await admin!.query<{
        id: string;
        decision: string;
      }>(
        `SELECT id, decision
           FROM document_block_signoffs
          WHERE document_id = $1 AND block_id = $2
          ORDER BY seq ASC`,
        [conflictId, conflictPurpose.blockId],
      );
      expect(conflictRows.rows).toHaveLength(2);
      const current = conflictRows.rows.at(-1)!;
      const conflictRequirements = await requirements(conflictId, authorToken);
      expect(blockByKey(conflictRequirements, 'purpose').status).toBe(
        current.decision === 'approved' ? 'approved' : 'changes_requested',
      );
      expect(conflictRequirements.summary.requiredApproved).toBe(
        current.decision === 'approved' ? 1 : 0,
      );
    });

    it('serializes accept against a committed blocking comment and writes no accept event', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const reviewerToken = await tokenFor(REVIEWER.role, REVIEWER.name);
      const documentId = await createDocument('Accept blocking race');
      const projection = await requirements(documentId, authorToken);
      expect(
        (await submit(documentId, authorToken, projection.manifestDigest))
          .status,
      ).toBe(200);
      await approveAllRequired(documentId, projection, reviewerToken);

      const thread = await request(`/api/documents/${documentId}/comments`, {
        body: {body: 'Race blocker', quote: 'Race'},
        method: 'POST',
        token: reviewerToken,
      });
      expect(thread.status, JSON.stringify(thread.body)).toBe(201);
      const threadId = String(thread.body.thread.id);

      const blocker = new Client({connectionString: TEST_DATABASE_URL});
      await blocker.connect();
      let committed = false;
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          'SELECT id FROM documents WHERE id = $1 FOR UPDATE',
          [documentId],
        );
        await blocker.query(
          `UPDATE comment_threads
              SET blocking = true,
                  blocking_marked_by = $3,
                  blocking_marked_at = now(),
                  updated_at = now()
            WHERE document_id = $1 AND id = $2`,
          [documentId, threadId, REVIEWER_ACTOR.id],
        );
        await blocker.query(
          `INSERT INTO comment_blocking_events
             (id, document_id, thread_id, blocking, actor_id, actor_name, reason)
           VALUES ($1, $2, $3, true, $4, $5, 'Race blocker')`,
          [
            randomUUID(),
            documentId,
            threadId,
            REVIEWER_ACTOR.id,
            REVIEWER_ACTOR.name,
          ],
        );

        let acceptOutcome: ApiResult | null = null;
        const accepting = accept(
          documentId,
          reviewerToken,
          projection.manifestDigest,
        ).then((result) => {
          acceptOutcome = result;
        });

        // Accept is queued behind the document row lock, not racing past it.
        await waitForLockWaiter();
        expect(acceptOutcome).toBeNull();

        await blocker.query('COMMIT');
        committed = true;
        await accepting;

        expect(acceptOutcome).toMatchObject({
          body: {code: 'NotSubmitted'},
          status: 409,
        });
      } finally {
        if (!committed) {
          await blocker.query('ROLLBACK');
        }
        await blocker.end();
      }

      expect((await statusEvents(documentId)).map((row) => row.event)).toEqual(
        ['submit'],
      );
    });

    it('runs the schema-2 lifecycle end to end from the YAML fixture', async () => {
      const template = await publishYamlFixture();
      const documentId = await createFromTemplate(template, {
        title: 'Vendor policy lifecycle',
      });
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const financeToken = await tokenForRoles('commenter', FINANCE_ROLE_NAME, {
        [YAML_TEMPLATE_ID]: ['finance-reviewer'],
      });
      const legalToken = await tokenForRoles('commenter', LEGAL_ROLE_NAME, {
        [YAML_TEMPLATE_ID]: ['legal-person'],
      });
      const ownerToken = await tokenFor('owner', OWNER_APPROVER_NAME);

      // The fixture seeds the locked budget table with three rows; the
      // jurisdiction paragraph is the only required block that needs text.
      await fillBlocks(documentId, {
        jurisdiction: 'The laws of England and Wales govern this agreement.',
      });

      const ready = await requirements(documentId, authorToken);
      expect(ready.digestVersion).toBe(2);
      expect(ready.sections.map((section) => section.key)).toEqual([
        'finance',
        'legal',
      ]);
      expect(ready.workflow).toEqual({
        id: 'flowdoc/single-review',
        state: 'ready',
        version: 1,
      });
      expect(ready.summary).toMatchObject({
        requiredTotal: 3,
        submissionMet: true,
      });

      const submitted = await submit(
        documentId,
        authorToken,
        ready.manifestDigest,
      );
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);

      // Named reviewers on a commenter base approve only their own section's
      // required blocks; the document author is a different actor.
      const financeView = await requirements(documentId, financeToken);
      const budget = blockByKey(financeView, 'budget');
      const financeApproval = await approve(
        documentId,
        financeToken,
        budget.blockId,
        budget.digest,
      );
      expect(financeApproval.status, JSON.stringify(financeApproval.body)).toBe(
        200,
      );

      // A named grant is scoped to its section: the finance reviewer cannot
      // approve a legal block.
      const jurisdiction = blockByKey(financeView, 'jurisdiction');
      const crossSection = await approve(
        documentId,
        financeToken,
        jurisdiction.blockId,
        jurisdiction.digest,
      );
      expect(crossSection.status).toBe(403);
      expect(crossSection.body.code).toBe('ReviewDenied');

      const legalView = await requirements(documentId, legalToken);
      for (const key of ['standard-clause', 'jurisdiction']) {
        const block = blockByKey(legalView, key);
        const result = await approve(
          documentId,
          legalToken,
          block.blockId,
          block.digest,
        );
        expect(result.status, JSON.stringify(result.body)).toBe(200);
      }

      const accepted = await accept(
        documentId,
        ownerToken,
        ready.manifestDigest,
      );
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      expect(accepted.body.toState).toBe('accepted');
      expect(accepted.body.snapshot).toMatchObject({
        digestVersion: 2,
        workflow: {id: 'flowdoc/single-review', version: 1},
      });
      const snapshot = accepted.body.snapshot as {
        sections: Array<{key: string; blocks: string[]}>;
        blocks: Array<{blockId: string; required: boolean}>;
        locks: Array<{blockId: string; readonly: boolean; locked: boolean}>;
      };
      expect(snapshot.sections.map((section) => section.key)).toEqual([
        'finance',
        'legal',
      ]);
      expect(snapshot.sections[0]!.blocks).toEqual([
        budget.blockId,
        blockByKey(financeView, 'assumptions').blockId,
      ]);
      expect(snapshot.locks).toHaveLength(2);
      expect(snapshot.locks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            blockId: budget.blockId,
            locked: true,
            readonly: true,
          }),
          expect.objectContaining({
            blockId: blockByKey(legalView, 'standard-clause').blockId,
            locked: true,
            readonly: true,
          }),
        ]),
      );
      expect((await requirements(documentId, authorToken)).status).toBe(
        'accepted',
      );
    });

    it('stales an approval when an approved block moves between sections', async () => {
      const template = await publishYamlFixture();
      const documentId = await createFromTemplate(template, {
        title: 'Vendor policy move',
      });
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const financeToken = await tokenForRoles('commenter', FINANCE_ROLE_NAME, {
        [YAML_TEMPLATE_ID]: ['finance-reviewer'],
      });
      await fillBlocks(documentId, {
        jurisdiction: 'The laws of England and Wales govern this agreement.',
      });
      const before = await requirements(documentId, authorToken);
      const submitted = await submit(
        documentId,
        authorToken,
        before.manifestDigest,
      );
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);

      const budget = blockByKey(before, 'budget');
      const approved = await approve(
        documentId,
        financeToken,
        budget.blockId,
        budget.digest,
      );
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect(
        blockByKey(await requirements(documentId, authorToken), 'budget'),
      ).toMatchObject({sectionKey: 'finance', status: 'approved'});

      await moveBlockToSection(documentId, 'budget', 'legal');

      const after = await requirements(documentId, financeToken);
      expect(blockByKey(after, 'budget')).toMatchObject({
        sectionKey: 'legal',
        stale: true,
        status: 'stale',
      });
      // The move changes the section-bound manifest digest and the block's
      // section, but not the flattened block order.
      expect(after.manifestDigest).not.toBe(before.manifestDigest);
    });

    it('traverses sectioned documents for blocks, comments, segments, and export', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument(
        'Section-aware traversal',
      );
      const projection = await requirements(documentId, authorToken);
      const budget = blockByKey(projection, 'budget');

      // Block list and read address the blocks inside the section wrappers.
      const blocks = await request(`/api/documents/${documentId}/blocks`, {
        token: authorToken,
      });
      expect(blocks.status, JSON.stringify(blocks.body)).toBe(200);
      const listed = blocks.body.blocks as Array<{
        id: string;
        index: number;
        type: string;
      }>;
      expect(listed).toHaveLength(projection.blocks.length);
      expect(listed.map((block) => block.id)).toEqual(
        expect.arrayContaining(projection.blocks.map((block) => block.blockId)),
      );

      const one = await request(
        `/api/documents/${documentId}/blocks/${budget.blockId}`,
        {token: authorToken},
      );
      expect(one.status, JSON.stringify(one.body)).toBe(200);
      expect(one.body.block.id).toBe(budget.blockId);

      // A block-associated comment resolves and persists on a sectioned doc.
      const comment = await request(`/api/documents/${documentId}/comments`, {
        body: {blockId: budget.blockId, body: 'Sectioned comment', quote: 'Budget'},
        method: 'POST',
        token: authorToken,
      });
      expect(comment.status, JSON.stringify(comment.body)).toBe(201);
      expect(comment.body.thread.blockId).toBe(budget.blockId);

      // Translation segments are non-empty and keyed by live block ids.
      const translation = await request(
        `/api/documents/${documentId}/translations/ar`,
        {body: {}, method: 'POST', token: authorToken},
      );
      expect(translation.status, JSON.stringify(translation.body)).toBe(200);
      const segments = translation.body.translation.segments as Array<{
        blockId: string;
      }>;
      expect(segments.length).toBeGreaterThan(0);
      expect(segments.map((segment) => segment.blockId)).toEqual(
        expect.arrayContaining(projection.blocks.map((block) => block.blockId)),
      );

      // A section-aware summary sees the text edit rather than an empty diff.
      const captureState = () =>
        withLiveDocument(
          requireHarness().hocuspocus,
          documentId,
          ({document}) => Y.encodeStateAsUpdate(document),
        );
      const beforeEdit = await captureState();
      const jurisdiction = blockByKey(projection, 'jurisdiction');
      const edited = await request(
        `/api/documents/${documentId}/blocks/${jurisdiction.blockId}/markdown`,
        {
          body: {markdown: 'Governing law revised'},
          method: 'PUT',
          token: authorToken,
        },
      );
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      const afterEdit = await captureState();
      expect(summarizeStates(beforeEdit, afterEdit)).toContain('edited 1 block');

      // Sectioned export renders the section labels as headings.
      const exported = await request(`/api/documents/${documentId}/markdown`, {
        token: authorToken,
      });
      expect(exported.status, JSON.stringify(exported.body)).toBe(200);
      expect(exported.body.markdown).toContain('Finance');
      expect(exported.body.markdown).toContain('Legal');
      expect(exported.body.markdown).toContain('Governing law revised');
    });

    it('appends without a target into the last section and reports inserted ids', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Sectioned append');
      const projection = await requirements(documentId, authorToken);
      const anchor = blockByKey(projection, 'assumptions');

      const insertedAfter = await request(
        `/api/documents/${documentId}/blocks`,
        {
          body: {
            afterBlockId: anchor.blockId,
            markdown: 'Inserted after assumptions',
          },
          method: 'POST',
          token: authorToken,
        },
      );
      expect(insertedAfter.status, JSON.stringify(insertedAfter.body)).toBe(
        201,
      );
      expect(insertedAfter.body.inserted).toBeGreaterThan(0);
      expect(insertedAfter.body.blockIds).toHaveLength(
        insertedAfter.body.inserted,
      );

      const appended = await request(`/api/documents/${documentId}/blocks`, {
        body: {markdown: 'Appended to the last section'},
        method: 'POST',
        token: authorToken,
      });
      expect(appended.status, JSON.stringify(appended.body)).toBe(201);
      const appendedIds = appended.body.blockIds as string[];
      expect(appendedIds.length).toBe(appended.body.inserted);

      const after = await requirements(documentId, authorToken);
      const listedIds = new Set(
        ((await request(`/api/documents/${documentId}/blocks`, {
          token: authorToken,
        })).body.blocks as Array<{id: string}>).map((block) => block.id),
      );
      for (const blockId of [
        ...(insertedAfter.body.blockIds as string[]),
        ...appendedIds,
      ]) {
        expect(listedIds.has(blockId)).toBe(true);
      }
      // Appending without a target never creates a root-level block.
      for (const blockId of appendedIds) {
        expect(
          after.blocks.find((block) => block.blockId === blockId)?.sectionKey,
        ).toBe('legal');
      }
    });

    it('refuses whole-document Markdown import into a sectioned document', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Sectioned import');
      const before = await requirements(documentId, authorToken);
      const beforeBlocks = (
        await request(`/api/documents/${documentId}/blocks`, {
          token: authorToken,
        })
      ).body.blocks;

      const imported = await request(`/api/documents/${documentId}/markdown`, {
        body: {markdown: '# Replaced\n\nFlat content'},
        method: 'PUT',
        token: authorToken,
      });
      expect(imported.status, JSON.stringify(imported.body)).toBe(409);
      expect(imported.body.code).toBe('SectionedDocumentImport');

      // Rejection happens before any mutation: digest, blocks, and version hold.
      const after = await requirements(documentId, authorToken);
      expect(after.manifestDigest).toBe(before.manifestDigest);
      expect(
        (
          await request(`/api/documents/${documentId}/blocks`, {
            token: authorToken,
          })
        ).body.blocks,
      ).toEqual(beforeBlocks);
      const stored = await admin!.query<{digest_version: number}>(
        'SELECT digest_version FROM documents WHERE id = $1',
        [documentId],
      );
      expect(stored.rows[0]!.digest_version).toBe(2);
    });

    it('refuses a history restore that would change a locked block', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const financeToken = await tokenForRoles('commenter', 'Amina', {
        [SCHEMA2_TEMPLATE_ID]: ['finance-reviewer'],
      });
      const documentId = await createSectionedDocument('Locked restore');
      const created = await requirements(documentId, authorToken);
      const budget = blockByKey(created, 'budget');
      const history = await request(`/api/documents/${documentId}/history`, {
        token: authorToken,
      });
      expect(history.status).toBe(200);
      const creationVersion = (
        history.body.versions as Array<{id: number; summary: string}>
      ).find((version) => version.summary === 'Document created');
      expect(creationVersion).toBeDefined();

      const lockPath = `/api/documents/${documentId}/blocks/${budget.blockId}/lock`;
      expect(
        (
          await request(lockPath, {
            body: {locked: false},
            method: 'POST',
            token: financeToken,
          })
        ).status,
      ).toBe(200);
      const changed = await request(
        `/api/documents/${documentId}/blocks/${budget.blockId}/markdown`,
        {
          body: {
            markdown:
              '| Cost centre | Amount |\n| --- | --- |\n| Platform | 999999 |',
          },
          method: 'PUT',
          token: financeToken,
        },
      );
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect(
        (
          await request(lockPath, {
            body: {locked: true},
            method: 'POST',
            token: financeToken,
          })
        ).status,
      ).toBe(200);

      const before = await requirements(documentId, authorToken);
      const restore = await request(
        `/api/documents/${documentId}/history/${creationVersion!.id}/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(restore.status, JSON.stringify(restore.body)).toBe(409);
      expect(restore.body.code).toBe('LockedBlockRestore');
      expect(String(restore.body.error)).toContain(budget.blockId);

      const after = await requirements(documentId, authorToken);
      expect(after.manifestDigest).toBe(before.manifestDigest);
    });

    it('refuses restoring a flat state into a sectioned document', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Flat restore');
      await insertVersion(
        documentId,
        AUTHOR_ACTOR,
        [AUTHOR_ACTOR],
        'Flat snapshot',
        createYStateFromMarkdown('# Flat\n\nReplacement content'),
      );
      const history = await request(`/api/documents/${documentId}/history`, {
        token: authorToken,
      });
      const flatVersion = (
        history.body.versions as Array<{id: number; summary: string}>
      ).find((version) => version.summary === 'Flat snapshot');
      expect(flatVersion).toBeDefined();

      const before = await requirements(documentId, authorToken);
      const restore = await request(
        `/api/documents/${documentId}/history/${flatVersion!.id}/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(restore.status, JSON.stringify(restore.body)).toBe(409);
      expect(restore.body.code).toBe('SectionStructureMismatch');

      const after = await requirements(documentId, authorToken);
      expect(after.manifestDigest).toBe(before.manifestDigest);
    });

    it('restores unlocked content when no locked block changes', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Unlocked restore');
      const created = await requirements(documentId, authorToken);
      const assumptions = blockByKey(created, 'assumptions');
      const history = await request(`/api/documents/${documentId}/history`, {
        token: authorToken,
      });
      const creationVersion = (
        history.body.versions as Array<{id: number; summary: string}>
      ).find((version) => version.summary === 'Document created');
      expect(creationVersion).toBeDefined();

      const edited = await request(
        `/api/documents/${documentId}/blocks/${assumptions.blockId}/markdown`,
        {
          body: {markdown: 'Changed modelling notes'},
          method: 'PUT',
          token: authorToken,
        },
      );
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      expect(
        (await requirements(documentId, authorToken)).manifestDigest,
      ).not.toBe(created.manifestDigest);

      const restore = await request(
        `/api/documents/${documentId}/history/${creationVersion!.id}/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(restore.status, JSON.stringify(restore.body)).toBe(200);

      const restored = await requirements(documentId, authorToken);
      expect(restored.manifestDigest).toBe(created.manifestDigest);
      expect(
        restored.blocks.find((block) => block.blockId === assumptions.blockId)
          ?.digest,
      ).toBe(assumptions.digest);
    });

    it('fails closed with 409 UnsupportedDefinition for an unsupported pinned manifest', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createDocument('Unsupported pinned schema');
      const blocks = await request(`/api/documents/${documentId}/blocks`, {
        token: authorToken,
      });
      const blockId = String(blocks.body.blocks[0].id);

      await admin!.query(
        `INSERT INTO templates
           (template_id, version, scope, bucket, status, label, manifest,
            manifest_hash, schema_version, created_by, published_at)
         VALUES ($1, $2, 'bucket', $3, 'published', $4, $5, 'bad', 4,
                 'task12-ops', now())`,
        [
          SCHEMA3_TEMPLATE_ID,
          TEMPLATE_VERSION,
          BUCKET,
          JSON.stringify({en: 'Future schema template'}),
          JSON.stringify({
            id: SCHEMA3_TEMPLATE_ID,
            schema: 4,
            version: TEMPLATE_VERSION,
          }),
        ],
      );
      await admin!.query(
        `UPDATE documents SET template_id = $2, template_version = $3
          WHERE id = $1`,
        [documentId, SCHEMA3_TEMPLATE_ID, TEMPLATE_VERSION],
      );

      const projection = await request(
        `/api/documents/${documentId}/requirements`,
        {token: authorToken},
      );
      expect(projection.status, JSON.stringify(projection.body)).toBe(409);
      expect(projection.body.code).toBe('UnsupportedDefinition');
      expect(projection.body.details?.path).toBe('$.schema');

      // The access/lock path uses the same loader: never a generic 500.
      const lock = await request(
        `/api/documents/${documentId}/blocks/${blockId}/lock`,
        {body: {locked: false}, method: 'POST', token: authorToken},
      );
      expect(lock.status, JSON.stringify(lock.body)).toBe(409);
      expect(lock.body.code).toBe('UnsupportedDefinition');
    });

    it('fails closed with 409 UnsupportedDefinition for an unknown stored check kind', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createDocument('Unsupported pinned check');
      await admin!.query(
        `INSERT INTO templates
           (template_id, version, scope, bucket, status, label, manifest,
            manifest_hash, schema_version, created_by, published_at)
         VALUES ($1, $2, 'bucket', $3, 'published', $4, $5, 'bad', 1,
                 'task12-ops', now())`,
        [
          BAD_CHECK_TEMPLATE_ID,
          TEMPLATE_VERSION,
          BUCKET,
          JSON.stringify({en: 'Unknown check template'}),
          JSON.stringify({
            ...MANIFEST,
            id: BAD_CHECK_TEMPLATE_ID,
            checks: [
              {
                id: 'mystery-check',
                kind: 'mystery',
                block: 'purpose',
                message: 'Not a known check',
              },
            ],
          }),
        ],
      );
      await admin!.query(
        `UPDATE documents SET template_id = $2, template_version = $3
          WHERE id = $1`,
        [documentId, BAD_CHECK_TEMPLATE_ID, TEMPLATE_VERSION],
      );

      const projection = await request(
        `/api/documents/${documentId}/requirements`,
        {token: authorToken},
      );
      expect(projection.status, JSON.stringify(projection.body)).toBe(409);
      expect(projection.body.code).toBe('UnsupportedDefinition');
      expect(projection.body.details?.path).toBe('$.checks[0].kind');
    });

    it('restores a moved and deleted block into its live section', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const documentId = await createSectionedDocument('Moved restore');
      await moveBlockToSection(documentId, 'assumptions', 'legal');
      const moved = await requirements(documentId, authorToken);
      const assumptions = blockByKey(moved, 'assumptions');
      expect(assumptions.sectionKey).toBe('legal');

      const deleted = await request(
        `/api/documents/${documentId}/blocks/${assumptions.blockId}`,
        {method: 'DELETE', token: authorToken},
      );
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(204);

      const restored = await request(
        `/api/documents/${documentId}/blocks/${assumptions.blockId}/restore`,
        {method: 'POST', token: authorToken},
      );
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);

      const after = await requirements(documentId, authorToken);
      expect(
        after.blocks.find((block) => block.blockId === assumptions.blockId)
          ?.sectionKey,
      ).toBe('legal');
      const registry = await admin!.query<{section_key: string | null}>(
        `SELECT section_key FROM document_blocks
          WHERE document_id = $1 AND block_id = $2`,
        [documentId, assumptions.blockId],
      );
      expect(registry.rows[0]!.section_key).toBe('legal');
    });

    it('flags lock events newer than acceptance in the requirements projection', async () => {
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const reviewerToken = await tokenFor(REVIEWER.role, REVIEWER.name);
      const financeToken = await tokenForRoles('commenter', FINANCE_ROLE_NAME, {
        [SCHEMA2_TEMPLATE_ID]: ['finance-reviewer'],
      });

      const acceptedThenUnlocked = await createSectionedDocument(
        'Post-accept unlock',
      );
      let projection = await requirements(acceptedThenUnlocked, authorToken);
      expect(
        (
          await submit(
            acceptedThenUnlocked,
            authorToken,
            projection.manifestDigest,
          )
        ).status,
      ).toBe(200);
      await approveAllRequired(acceptedThenUnlocked, projection, reviewerToken);
      expect(
        (
          await accept(
            acceptedThenUnlocked,
            reviewerToken,
            projection.manifestDigest,
          )
        ).status,
      ).toBe(200);

      const budget = blockByKey(projection, 'budget');
      const unlock = await request(
        `/api/documents/${acceptedThenUnlocked}/blocks/${budget.blockId}/lock`,
        {
          body: {locked: false, reason: 'After acceptance'},
          method: 'POST',
          token: financeToken,
        },
      );
      expect(unlock.status, JSON.stringify(unlock.body)).toBe(200);

      const afterAcceptUnlock = await requirements(
        acceptedThenUnlocked,
        authorToken,
      );
      const afterBudget = blockByKey(afterAcceptUnlock, 'budget');
      expect(afterBudget.lastLockEvent).toMatchObject({
        action: 'unlock',
        actorName: FINANCE_ROLE_NAME,
        reason: 'After acceptance',
      });
      expect(typeof afterBudget.lastLockEvent?.at).toBe('string');
      expect(afterBudget.changedSinceAcceptance).toBe(true);

      const unlockedBeforeAccept = await createSectionedDocument(
        'Pre-accept unlock',
      );
      projection = await requirements(unlockedBeforeAccept, authorToken);
      const preBudgetRow = blockByKey(projection, 'budget');
      expect(
        (
          await request(
            `/api/documents/${unlockedBeforeAccept}/blocks/${preBudgetRow.blockId}/lock`,
            {
              body: {locked: false},
              method: 'POST',
              token: financeToken,
            },
          )
        ).status,
      ).toBe(200);
      projection = await requirements(unlockedBeforeAccept, authorToken);
      expect(
        (
          await submit(
            unlockedBeforeAccept,
            authorToken,
            projection.manifestDigest,
          )
        ).status,
      ).toBe(200);
      await approveAllRequired(
        unlockedBeforeAccept,
        projection,
        reviewerToken,
      );
      expect(
        (
          await accept(
            unlockedBeforeAccept,
            reviewerToken,
            projection.manifestDigest,
          )
        ).status,
      ).toBe(200);

      const preAccept = await requirements(unlockedBeforeAccept, authorToken);
      const preBudget = blockByKey(preAccept, 'budget');
      expect(preBudget.lastLockEvent?.action).toBe('unlock');
      expect(preBudget.changedSinceAcceptance).toBe(false);
    });

    it('refuses a section editor on another section and on whole-document restore', async () => {
      const template = await publishYamlFixture();
      const documentId = await createFromTemplate(template, {
        title: 'Vendor policy refusals',
      });
      const authorToken = await tokenFor(AUTHOR.role, AUTHOR.name);
      const financeToken = await tokenForRoles('commenter', FINANCE_ROLE_NAME, {
        [YAML_TEMPLATE_ID]: ['finance-reviewer'],
      });
      const projection = await requirements(documentId, authorToken);

      // The named editor may write inside its own section...
      const assumptions = blockByKey(projection, 'assumptions');
      const ownSection = await request(
        `/api/documents/${documentId}/blocks/${assumptions.blockId}/markdown`,
        {
          body: {markdown: 'Finance modelling notes.'},
          method: 'PUT',
          token: financeToken,
        },
      );
      expect(ownSection.status, JSON.stringify(ownSection.body)).toBe(200);

      // ...but not in another section.
      const jurisdiction = blockByKey(projection, 'jurisdiction');
      const otherSection = await request(
        `/api/documents/${documentId}/blocks/${jurisdiction.blockId}/markdown`,
        {
          body: {markdown: 'A section editor cannot write this.'},
          method: 'PUT',
          token: financeToken,
        },
      );
      expect(otherSection.status).toBe(403);
      expect(otherSection.body.code).toBe('WriteDenied');

      // Whole-document restore stays a base-write action: a section grant is
      // never enough to rewrite history.
      const history = await request(`/api/documents/${documentId}/history`, {
        token: financeToken,
      });
      expect(history.status, JSON.stringify(history.body)).toBe(200);
      const versionId = history.body.versions[0].id;
      const restore = await request(
        `/api/documents/${documentId}/history/${versionId}/restore`,
        {method: 'POST', token: financeToken},
      );
      expect(restore.status).toBe(403);

      // A named section reviewer cannot accept the whole document; acceptance
      // requires the base review role. Re-read the projection after the edit so
      // the refusal proves authorization, not a stale expected digest.
      const currentProjection = await requirements(documentId, authorToken);
      const unacceptable = await accept(
        documentId,
        financeToken,
        currentProjection.manifestDigest,
      );
      expect(unacceptable.status, JSON.stringify(unacceptable.body)).toBe(403);
    });
  },
);

describe.skipIf(!TEST_DATABASE_URL)(
  'template migrations (real Postgres)',
  () => {
    const schema = `task12_migrations_${randomUUID().replaceAll('-', '_')}`;

    beforeAll(async () => {
      migrationAdmin = new Client({connectionString: TEST_DATABASE_URL});
      await migrationAdmin.connect();
      await migrationAdmin.query(`CREATE SCHEMA "${schema}"`);
    });

    afterAll(async () => {
      if (migrationAdmin !== undefined) {
        await migrationAdmin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await migrationAdmin.end();
      }
    });

    it('applies all migrations, reruns idempotently, and rolls 0011-0009 back and forward', async () => {
      const options = {
        connectionString: TEST_DATABASE_URL,
        migrationsDir: MIGRATIONS_DIR,
        schema,
      };

      const firstRun = await runMigrations(options);
      expect(firstRun.applied).toHaveLength(17);
      expect(firstRun.applied).toContain('0009_comment_blocking_events.sql');
      expect(firstRun.applied).toContain('0010_lifecycle_sequences.sql');
      expect(firstRun.applied).toContain('0011_template_sections.sql');
      expect(firstRun.alreadyApplied).toEqual([]);

      const status = await getMigrationStatus(options);
      expect(status.pending).toEqual([]);
      expect(status.drifted).toEqual([]);
      expect(status.applied).toHaveLength(17);

      // A second run is a no-op: every file is already recorded.
      const secondRun = await runMigrations(options);
      expect(secondRun.applied).toEqual([]);
      expect(secondRun.alreadyApplied).toHaveLength(17);

      await migrationAdmin!.query(`SET search_path TO "${schema}"`);
      const tableBefore = await migrationAdmin!.query<{exists: boolean}>(
        `SELECT to_regclass('comment_blocking_events') IS NOT NULL AS exists`,
      );
      expect(tableBefore.rows[0]!.exists).toBe(true);
      const indexBefore = await migrationAdmin!.query<{indexname: string}>(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = current_schema()
            AND tablename = 'comment_blocking_events'`,
      );
      expect(indexBefore.rows.map((row) => row.indexname)).toContain(
        'comment_blocking_events_seq_idx',
      );

      const rolledBack = await rollbackMigration(10, options);
      expect(rolledBack.reverted).toEqual([
        '0017_tree_lifecycle_security.sql',
        '0016_template_tree_blueprints.sql',
        '0015_document_tree_history.sql',
        '0014_document_tree_event_seq.sql',
        '0013_document_tree.sql',
        '0012_multi_instance.sql',
        '0011_template_sections.sql',
        '0010_lifecycle_sequences.sql',
      ]);
      const sectionsAfterRollback = await migrationAdmin!.query<{exists: boolean}>(
        `SELECT to_regclass('document_sections') IS NOT NULL AS exists`,
      );
      expect(sectionsAfterRollback.rows[0]!.exists).toBe(false);
      const schemaColumnAfterRollback = await migrationAdmin!.query<{
        exists: boolean;
      }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'documents'
              AND column_name = 'template_schema_version'
         ) AS exists`,
      );
      expect(schemaColumnAfterRollback.rows[0]!.exists).toBe(false);
      const seqAfterRollback = await migrationAdmin!.query<{exists: boolean}>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'document_status_events'
              AND column_name = 'seq'
         ) AS exists`,
      );
      expect(seqAfterRollback.rows[0]!.exists).toBe(false);
      const rolledBackNine = await rollbackMigration(9, options);
      expect(rolledBackNine.reverted).toEqual([
        '0009_comment_blocking_events.sql',
      ]);
      const tableAfter = await migrationAdmin!.query<{exists: boolean}>(
        `SELECT to_regclass('comment_blocking_events') IS NOT NULL AS exists`,
      );
      expect(tableAfter.rows[0]!.exists).toBe(false);
      const pendingAfterRollback = await getMigrationStatus(options);
      expect(pendingAfterRollback.pending).toEqual([
        '0009_comment_blocking_events.sql',
        '0010_lifecycle_sequences.sql',
        '0011_template_sections.sql',
        '0012_multi_instance.sql',
        '0013_document_tree.sql',
        '0014_document_tree_event_seq.sql',
        '0015_document_tree_history.sql',
        '0016_template_tree_blueprints.sql',
        '0017_tree_lifecycle_security.sql',
      ]);

      const reapplied = await runMigrations(options);
      expect(reapplied.applied).toEqual([
        '0009_comment_blocking_events.sql',
        '0010_lifecycle_sequences.sql',
        '0011_template_sections.sql',
        '0012_multi_instance.sql',
        '0013_document_tree.sql',
        '0014_document_tree_event_seq.sql',
        '0015_document_tree_history.sql',
        '0016_template_tree_blueprints.sql',
        '0017_tree_lifecycle_security.sql',
      ]);
      const tableRestored = await migrationAdmin!.query<{exists: boolean}>(
        `SELECT to_regclass('comment_blocking_events') IS NOT NULL AS exists`,
      );
      expect(tableRestored.rows[0]!.exists).toBe(true);
      const sectionsRestored = await migrationAdmin!.query<{exists: boolean}>(
        `SELECT to_regclass('document_sections') IS NOT NULL AS exists`,
      );
      expect(sectionsRestored.rows[0]!.exists).toBe(true);
    });

    it('applies and rolls back migration 0011 and later migrations twice on a fresh scratch database', async () => {
      const scratchDatabase = `flowdoc_sections_migrate_test_${SUFFIX}`;
      const scratchUrl = new URL(TEST_DATABASE_URL);
      scratchUrl.pathname = `/${scratchDatabase}`;
      const scratchOptions = {
        connectionString: scratchUrl.toString(),
        migrationsDir: MIGRATIONS_DIR,
      };
      const serverAdmin = new Client({connectionString: TEST_DATABASE_URL});
      await serverAdmin.connect();

      // Never reuse the suite database for destructive checks: create a
      // scratch database on the same server and drop it in `finally`.
      const assert0011State = async (present: boolean): Promise<void> => {
        const client = new Client({connectionString: scratchUrl.toString()});
        await client.connect();
        try {
          const objects = await client.query<{
            block_lock_events: string | null;
            block_signoff_review_unit: boolean;
            documents_schema_version: boolean;
            sections_table: string | null;
            status_event_from_state: boolean;
          }>(
            `SELECT
               to_regclass('document_sections')::text AS sections_table,
               to_regclass('document_block_lock_events')::text
                 AS block_lock_events,
               EXISTS (
                 SELECT 1 FROM information_schema.columns
                  WHERE table_schema = current_schema()
                    AND table_name = 'documents'
                    AND column_name = 'template_schema_version'
               ) AS documents_schema_version,
               EXISTS (
                 SELECT 1 FROM information_schema.columns
                  WHERE table_schema = current_schema()
                    AND table_name = 'document_status_events'
                    AND column_name = 'from_state'
               ) AS status_event_from_state,
               EXISTS (
                 SELECT 1 FROM information_schema.columns
                  WHERE table_schema = current_schema()
                    AND table_name = 'document_block_signoffs'
                    AND column_name = 'review_unit'
               ) AS block_signoff_review_unit`,
          );
          const row = objects.rows[0]!;
          expect(row.sections_table !== null).toBe(present);
          expect(row.block_lock_events !== null).toBe(present);
          expect(row.documents_schema_version).toBe(present);
          expect(row.status_event_from_state).toBe(present);
          expect(row.block_signoff_review_unit).toBe(present);

          const recorded = await client.query<{count: number}>(
            `SELECT count(*)::int AS count
               FROM schema_migrations
              WHERE name = '0011_template_sections.sql'`,
          );
          expect(recorded.rows[0]!.count).toBe(present ? 1 : 0);
        } finally {
          await client.end();
        }
      };

      try {
        await serverAdmin.query(
          `DROP DATABASE IF EXISTS "${scratchDatabase}" WITH (FORCE)`,
        );
        await serverAdmin.query(`CREATE DATABASE "${scratchDatabase}"`);

        for (let cycle = 1; cycle <= 2; cycle += 1) {
          const applied = await runMigrations(scratchOptions);
          if (cycle === 1) {
            expect(applied.applied).toHaveLength(17);
            expect(applied.applied).toContain('0011_template_sections.sql');
            expect(applied.alreadyApplied).toEqual([]);
          } else {
            // The first rollback removed 0011–0017, so the second cycle
            // applies those seven on top of the ten earlier migrations.
            expect(applied.applied).toEqual([
              '0011_template_sections.sql',
              '0012_multi_instance.sql',
              '0013_document_tree.sql',
              '0014_document_tree_event_seq.sql',
              '0015_document_tree_history.sql',
              '0016_template_tree_blueprints.sql',
              '0017_tree_lifecycle_security.sql',
            ]);
            expect(applied.alreadyApplied).toHaveLength(10);
          }
          await assert0011State(true);

          const rolledBack = await rollbackMigration(11, scratchOptions);
          expect(rolledBack.reverted).toEqual([
            '0017_tree_lifecycle_security.sql',
            '0016_template_tree_blueprints.sql',
            '0015_document_tree_history.sql',
            '0014_document_tree_event_seq.sql',
            '0013_document_tree.sql',
            '0012_multi_instance.sql',
            '0011_template_sections.sql',
          ]);
          await assert0011State(false);

          const status = await getMigrationStatus(scratchOptions);
          expect(status.pending).toEqual([
            '0011_template_sections.sql',
            '0012_multi_instance.sql',
            '0013_document_tree.sql',
            '0014_document_tree_event_seq.sql',
            '0015_document_tree_history.sql',
            '0016_template_tree_blueprints.sql',
            '0017_tree_lifecycle_security.sql',
          ]);
          expect(status.applied).toHaveLength(10);
          expect(status.drifted).toEqual([]);
        }
      } finally {
        await serverAdmin
          .query(`DROP DATABASE IF EXISTS "${scratchDatabase}" WITH (FORCE)`)
          .catch(() => undefined);
        await serverAdmin.end();
      }
    });
  },
);
