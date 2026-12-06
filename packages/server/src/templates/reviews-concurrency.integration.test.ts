import {randomUUID} from 'node:crypto';

import {Hocuspocus} from '@hocuspocus/server';
import {blockIdState} from '@lexical/extension';
import {$createHeadingNode} from '@lexical/rich-text';
import {$createTextNode, $getRoot, $setState} from 'lexical';
import {Client} from 'pg';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {runMigrations} from '../migrations.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';
const describeDb = TEST_DATABASE_URL === '' ? describe.skip : describe;

const DOCUMENT_ID = `doc-${randomUUID()}`;
const THREAD_ID = 'thread-blocking';
const AUTHOR = {color: '#2563eb', id: 'user-author', name: 'Ada'};
const REVIEWER = {color: '#db2777', id: 'user-reviewer', name: 'Rae'};
const REVIEWER_CLAIMS = {
  actor: REVIEWER,
  bucket: 'acme',
  prefix: '',
  role: 'reviewer' as const,
};
const BLOCK_ID = 'block-purpose';

const MANIFEST = {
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
  ],
  checks: [],
};

type Harness = {
  schema: string;
  admin: Client;
  blocker: Client;
  pool: {end: () => Promise<void>};
  hocuspocus: Hocuspocus;
  reviews: typeof import('./reviews.js');
  comments: typeof import('../comments-db.js');
  requirements: typeof import('./requirements.js');
  manifestDigest: string;
  stop: () => Promise<void>;
};

function schemaUrl(schema: string): string {
  const url = new URL(TEST_DATABASE_URL);
  url.searchParams.set('options', `-csearch_path=${schema}`);
  return url.toString();
}

async function buildHarness(): Promise<Harness> {
  const schema = `task8_concurrency_${randomUUID().replaceAll('-', '_')}`;
  const admin = new Client({connectionString: TEST_DATABASE_URL});
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.query(`SET search_path TO "${schema}"`);
  await runMigrations({
    connectionString: TEST_DATABASE_URL,
    migrationsDir: new URL('../../../../migrations', import.meta.url).pathname,
    schema,
  });

  process.env.DATABASE_URL = schemaUrl(schema);
  const reviews = await import('./reviews.js');
  const comments = await import('../comments-db.js');
  const requirements = await import('./requirements.js');
  const {pool} = await import('../db-pool.js');
  const {bindHeadlessDocument, createHeadlessEditor} = await import(
    '../editor.js'
  );

  const hocuspocus = new Hocuspocus({quiet: true});
  reviews.setReviewHocuspocus(hocuspocus);

  // Seed the document, pinned template, and block registry.
  await admin.query(
    `INSERT INTO documents
       (id, title, bucket, key, template_id, template_version, created_by,
        created_by_name)
     VALUES ($1, 'Controlled policy', 'default', $2, $3, $4, $5, $6)`,
    [
      DOCUMENT_ID,
      DOCUMENT_ID,
      MANIFEST.id,
      MANIFEST.version,
      AUTHOR.id,
      AUTHOR.name,
    ],
  );
  await admin.query(
    `INSERT INTO templates
       (template_id, version, scope, status, label, manifest, manifest_hash)
     VALUES ($1, $2, 'deployment', 'published', $3::jsonb, $4::jsonb, 'hash')`,
    [
      MANIFEST.id,
      MANIFEST.version,
      JSON.stringify(MANIFEST.label),
      JSON.stringify(MANIFEST),
    ],
  );
  await admin.query(
    `INSERT INTO document_blocks
       (document_id, block_id, position_key, block_type, ordinal, required,
        label, instructions)
     VALUES ($1, $2, 'purpose', 'heading', 0, true, $3::jsonb, NULL)`,
    [DOCUMENT_ID, BLOCK_ID, JSON.stringify({en: 'Purpose'})],
  );

  // Seed the live editable document.
  const connection = await hocuspocus.openDirectConnection(DOCUMENT_ID, {
    user: AUTHOR,
  });
  const document = connection.document;
  if (!document) {
    throw new Error('Live document did not open');
  }
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, DOCUMENT_ID);
  try {
    await connection.transact(() => {
      editor.update(
        () => {
          $getRoot().clear();
          const heading = $createHeadingNode('h1').append(
            $createTextNode('Controlled policy'),
          );
          $setState(heading, blockIdState, BLOCK_ID);
          $getRoot().append(heading);
        },
        {discrete: true},
      );
    });
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }

  const projection = await requirements.getRequirements({
    documentId: DOCUMENT_ID,
    hocuspocus,
    actor: REVIEWER,
    claims: REVIEWER_CLAIMS,
  });
  await admin.query(
    `INSERT INTO document_status_events
       (id, document_id, event, actor_id, actor_name, reason, manifest_digest)
     VALUES ($1, $2, 'submit', $3, $4, NULL, $5)`,
    [randomUUID(), DOCUMENT_ID, AUTHOR.id, AUTHOR.name, projection.manifestDigest],
  );
  await admin.query(
    `INSERT INTO comment_threads
       (id, document_id, quote, body, author_id, author_name)
     VALUES ($1, $2, 'Needs a citation', 'Please cite this', $3, $4)`,
    [THREAD_ID, DOCUMENT_ID, AUTHOR.id, AUTHOR.name],
  );

  const blocker = new Client({connectionString: schemaUrl(schema)});
  await blocker.connect();

  return {
    schema,
    admin,
    blocker,
    pool,
    hocuspocus,
    reviews,
    comments,
    requirements,
    manifestDigest: projection.manifestDigest,
    stop: async () => {
      await blocker.end();
      for (const live of [...hocuspocus.documents.values()]) {
        await hocuspocus.unloadDocument(live);
      }
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    },
  };
}

describeDb('accept vs. comment blocking (real Postgres)', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await buildHarness();
  });

  afterAll(async () => {
    if (harness !== undefined) {
      await harness.stop();
    }
  });

  it('keeps blocking audit when the comment thread is deleted', async () => {
    const threadId = 'thread-audit';
    await harness.admin.query(
      `INSERT INTO comment_threads
         (id, document_id, quote, body, author_id, author_name)
       VALUES ($1, $2, 'Audit', 'Audit', $3, $4)`,
      [threadId, DOCUMENT_ID, AUTHOR.id, AUTHOR.name],
    );
    await harness.admin.query(
      `INSERT INTO comment_blocking_events
         (id, document_id, thread_id, blocking, actor_id, actor_name, reason)
       VALUES ($1, $2, $3, true, $4, $5, 'Deleted thread')`,
      [randomUUID(), DOCUMENT_ID, threadId, REVIEWER.id, REVIEWER.name],
    );

    await harness.admin.query(
      'DELETE FROM comment_threads WHERE document_id = $1 AND id = $2',
      [DOCUMENT_ID, threadId],
    );

    const events = await harness.admin.query(
      `SELECT blocking FROM comment_blocking_events
        WHERE document_id = $1 AND thread_id = $2`,
      [DOCUMENT_ID, threadId],
    );
    expect(events.rows).toEqual([{blocking: true}]);
  });

  it('clears blocking when the thread is resolved and never restores it', async () => {
    const threadId = 'thread-resolve';
    await harness.admin.query(
      `INSERT INTO comment_threads
         (id, document_id, quote, body, author_id, author_name, blocking)
       VALUES ($1, $2, 'Resolve', 'Resolve', $3, $4, true)`,
      [threadId, DOCUMENT_ID, AUTHOR.id, AUTHOR.name],
    );

    const resolved = await harness.comments.setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId,
      resolved: true,
      actor: REVIEWER,
      canClearBlocking: true,
    });
    expect(resolved?.resolved).toBe(true);
    expect(resolved?.blocking).toBe(false);

    const cleared = await harness.admin.query(
      `SELECT blocking, actor_id, reason
         FROM comment_blocking_events
        WHERE document_id = $1 AND thread_id = $2`,
      [DOCUMENT_ID, threadId],
    );
    expect(cleared.rows).toEqual([
      {blocking: false, actor_id: REVIEWER.id, reason: 'resolved'},
    ]);

    const reopened = await harness.comments.setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId,
      resolved: false,
      actor: REVIEWER,
      canClearBlocking: true,
    });
    expect(reopened?.resolved).toBe(false);
    expect(reopened?.blocking).toBe(false);
  });

  it('waits for the document lock before resolving a blocking thread', async () => {
    const threadId = 'thread-resolve-lock';
    await harness.admin.query(
      `INSERT INTO comment_threads
         (id, document_id, quote, body, author_id, author_name, blocking)
       VALUES ($1, $2, 'Locked', 'Locked', $3, $4, true)`,
      [threadId, DOCUMENT_ID, AUTHOR.id, AUTHOR.name],
    );

    await harness.blocker.query('BEGIN');
    let committed = false;
    try {
      await harness.blocker.query(
        'SELECT id FROM documents WHERE id = $1 FOR UPDATE',
        [DOCUMENT_ID],
      );

      let outcome: unknown = null;
      const resolving = harness.comments
        .setCommentResolved({
          documentId: DOCUMENT_ID,
          threadId,
          resolved: true,
          actor: REVIEWER,
          canClearBlocking: true,
        })
        .then(
          (thread) => {
            outcome = thread;
          },
          (error: unknown) => {
            outcome = error;
          },
        );

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(outcome).toBeNull();

      await harness.blocker.query('COMMIT');
      committed = true;
      await resolving;

      expect(outcome).toMatchObject({blocking: false, resolved: true});
    } finally {
      if (!committed) {
        await harness.blocker.query('ROLLBACK');
      }
    }
  });

  it('deletes a blocking thread only with review and audits the clear', async () => {
    const threadId = 'thread-delete-blocking';
    await harness.admin.query(
      `INSERT INTO comment_threads
         (id, document_id, quote, body, author_id, author_name, blocking)
       VALUES ($1, $2, 'Delete', 'Delete', $3, $4, true)`,
      [threadId, DOCUMENT_ID, AUTHOR.id, AUTHOR.name],
    );

    await expect(
      harness.comments.deleteCommentThread({
        documentId: DOCUMENT_ID,
        threadId,
        actor: AUTHOR,
        canDeleteBlocking: false,
      }),
    ).rejects.toMatchObject({status: 403});

    const stillThere = await harness.admin.query(
      'SELECT id FROM comment_threads WHERE document_id = $1 AND id = $2',
      [DOCUMENT_ID, threadId],
    );
    expect(stillThere.rows).toHaveLength(1);

    const deleted = await harness.comments.deleteCommentThread({
      documentId: DOCUMENT_ID,
      threadId,
      actor: REVIEWER,
      canDeleteBlocking: true,
    });
    expect(deleted).toBe(true);

    const events = await harness.admin.query(
      `SELECT blocking, actor_id, reason FROM comment_blocking_events
        WHERE document_id = $1 AND thread_id = $2`,
      [DOCUMENT_ID, threadId],
    );
    expect(events.rows).toEqual([
      {blocking: false, actor_id: REVIEWER.id, reason: 'thread deleted'},
    ]);
  });

  it('waits for a blocker commit, then sees it and refuses acceptance', async () => {
    await harness.blocker.query('BEGIN');
    let committed = false;
    try {
      await harness.blocker.query(
        'SELECT id FROM documents WHERE id = $1 FOR UPDATE',
        [DOCUMENT_ID],
      );
      await harness.blocker.query(
        `UPDATE comment_threads
            SET blocking = true,
                blocking_marked_by = $3,
                blocking_marked_at = now(),
                updated_at = now()
          WHERE document_id = $1 AND id = $2`,
        [DOCUMENT_ID, THREAD_ID, REVIEWER.id],
      );
      await harness.blocker.query(
        `INSERT INTO comment_blocking_events
           (id, document_id, thread_id, blocking, actor_id, actor_name, reason)
         VALUES ($1, $2, $3, true, $4, $5, 'Real DB race')`,
        [randomUUID(), DOCUMENT_ID, THREAD_ID, REVIEWER.id, REVIEWER.name],
      );

      let outcome: unknown = null;
      const accept = harness.reviews
        .acceptDocument({
          documentId: DOCUMENT_ID,
          expectedManifestDigest: harness.manifestDigest,
          actor: REVIEWER,
        })
        .then(
          (event) => {
            outcome = event;
          },
          (error: unknown) => {
            outcome = error;
          },
        );

      // Accept is waiting on the document row lock, not racing past it.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(outcome).toBeNull();

      await harness.blocker.query('COMMIT');
      committed = true;
      await accept;

      expect(outcome).toMatchObject({status: 409, code: 'NotSubmitted'});
      const events = await harness.admin.query(
        `SELECT event FROM document_status_events
          WHERE document_id = $1 ORDER BY seq ASC`,
        [DOCUMENT_ID],
      );
      expect(events.rows.map((row) => row.event)).toEqual(['submit']);
    } finally {
      if (!committed) {
        await harness.blocker.query('ROLLBACK');
      }
    }
  });

  it('orders latest sign-offs and events by commit sequence, not transaction start', async () => {
    const documentId = `doc-order-${randomUUID()}`;
    await harness.admin.query(
      `INSERT INTO documents
         (id, title, bucket, key, template_id, template_version, created_by,
          created_by_name)
       VALUES ($1, 'Ordered document', 'default', $1, $2, $3, $4, $5)`,
      [
        documentId,
        MANIFEST.id,
        MANIFEST.version,
        AUTHOR.id,
        AUTHOR.name,
      ],
    );
    await harness.admin.query(
      `INSERT INTO document_blocks
         (document_id, block_id, position_key, block_type, ordinal, required,
          label, instructions)
       VALUES ($1, $2, 'purpose', 'heading', 0, true, $3::jsonb, NULL)`,
      [documentId, BLOCK_ID, JSON.stringify({en: 'Purpose'})],
    );

    const {bindHeadlessDocument, createHeadlessEditor} = await import(
      '../editor.js'
    );
    const connection = await harness.hocuspocus.openDirectConnection(
      documentId,
      {user: AUTHOR},
    );
    const live = connection.document;
    if (!live) {
      throw new Error('Live document did not open');
    }
    const editor = createHeadlessEditor();
    const bound = bindHeadlessDocument(editor, live, documentId);
    try {
      await connection.transact(() => {
        editor.update(
          () => {
            $getRoot().clear();
            const heading = $createHeadingNode('h1').append(
              $createTextNode('Controlled policy'),
            );
            $setState(heading, blockIdState, BLOCK_ID);
            $getRoot().append(heading);
          },
          {discrete: true},
        );
      });
    } finally {
      bound.dispose();
      await connection.disconnect({unloadImmediately: false});
    }

    const projection = await harness.requirements.getRequirements({
      documentId,
      hocuspocus: harness.hocuspocus,
      actor: REVIEWER,
      claims: REVIEWER_CLAIMS,
    });
    const purpose = projection.blocks.find(
      (block) => block.blockId === BLOCK_ID,
    )!;
    await harness.admin.query(
      `INSERT INTO document_status_events
         (id, document_id, event, actor_id, actor_name, reason, manifest_digest)
       VALUES ($1, $2, 'submit', $3, $4, NULL, $5)`,
      [
        randomUUID(),
        documentId,
        AUTHOR.id,
        AUTHOR.name,
        projection.manifestDigest,
      ],
    );

    const insertSignoff = (
      client: Client,
      decision: 'approved' | 'changes_requested',
      reason: string,
    ) =>
      client.query(
        `INSERT INTO document_block_signoffs
           (id, document_id, block_id, stage, decision, reviewer_id,
            reviewer_name, content_digest, template_version, reason)
         VALUES ($1, $2, $3, 'approval', $4, $5, $6, $7, $8, $9)`,
        [
          randomUUID(),
          documentId,
          BLOCK_ID,
          decision,
          REVIEWER.id,
          REVIEWER.name,
          purpose.digest,
          MANIFEST.version,
          reason,
        ],
      );

    const early = new Client({connectionString: schemaUrl(harness.schema)});
    const later = new Client({connectionString: schemaUrl(harness.schema)});
    await early.connect();
    await later.connect();
    try {
      // `early` starts first, so its created_at is earlier. It commits last
      // and must still be the latest decision.
      await early.query('BEGIN');
      await later.query('BEGIN');
      await insertSignoff(later, 'approved', 'Looks right');
      await later.query('COMMIT');
      await insertSignoff(early, 'changes_requested', 'Tighten this');
      await early.query('COMMIT');

      const latest = await harness.admin.query<{decision: string}>(
        `SELECT decision FROM document_block_signoffs
          WHERE document_id = $1
          ORDER BY seq DESC
          LIMIT 1`,
        [documentId],
      );
      expect(latest.rows).toEqual([{decision: 'changes_requested'}]);

      const afterSignoff = await harness.requirements.getRequirements({
        documentId,
        hocuspocus: harness.hocuspocus,
        actor: REVIEWER,
        claims: REVIEWER_CLAIMS,
      });
      expect(
        afterSignoff.blocks.find((block) => block.blockId === BLOCK_ID)
          ?.status,
      ).toBe('changes_requested');

      // The same pattern for lifecycle events: accept commits first, reopen
      // starts earlier but commits later and must win.
      await early.query('BEGIN');
      await later.query('BEGIN');
      await later.query(
        `INSERT INTO document_status_events
           (id, document_id, event, actor_id, actor_name, reason,
            manifest_digest)
         VALUES ($1, $2, 'accept', $3, $4, NULL, $5)`,
        [
          randomUUID(),
          documentId,
          REVIEWER.id,
          REVIEWER.name,
          projection.manifestDigest,
        ],
      );
      await later.query('COMMIT');
      await early.query(
        `INSERT INTO document_status_events
           (id, document_id, event, actor_id, actor_name, reason,
            manifest_digest)
         VALUES ($1, $2, 'reopen', $3, $4, 'Later commit', $5)`,
        [
          randomUUID(),
          documentId,
          REVIEWER.id,
          REVIEWER.name,
          projection.manifestDigest,
        ],
      );
      await early.query('COMMIT');

      const events = await harness.admin.query<{event: string}>(
        `SELECT event FROM document_status_events
          WHERE document_id = $1
          ORDER BY seq ASC`,
        [documentId],
      );
      expect(events.rows.map((row) => row.event)).toEqual([
        'submit',
        'accept',
        'reopen',
      ]);
      const afterEvents = await harness.requirements.getRequirements({
        documentId,
        hocuspocus: harness.hocuspocus,
        actor: REVIEWER,
        claims: REVIEWER_CLAIMS,
      });
      expect(afterEvents.status).toBe('reopened');
    } finally {
      await early.query('ROLLBACK').catch(() => undefined);
      await early.end();
      await later.end();
    }
  });
});
