import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';

import {$getBlockId} from '@lexical/extension';
import {$createTextNode, $getRoot, $isElementNode} from 'lexical';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import * as Y from 'yjs';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {documentPersistence} from '../document-persistence.js';
import {readStoredState} from '../document-store.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {publishTemplate} from '../templates/db.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {loadReviewTree, loadSectionRequirement} from './review-db.js';
import {
  acceptSection,
  reopenSection,
  returnSection,
  submitSection,
} from './section-review.js';

const owner: Actor = {id: 'review-owner', name: 'Tree Owner'};
const author: Actor = {id: 'review-author', name: 'Section Author'};
const reviewer: Actor = {id: 'review-reviewer', name: 'Section Reviewer'};

const ownerClaims = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const authorClaims = {role: 'editor', scope: 'tree-wide', binding: {}} as const;
const reviewerClaims = {role: 'reviewer', scope: 'tree-wide', binding: {}} as const;

const treeIds = new Set<string>();
const templateIds = new Set<string>();
let template: TemplateRecord;

function manifest(): TreeTemplateManifest {
  const id = `test/section-review-${randomUUID()}`;
  templateIds.add(id);
  return {
    schema: 1,
    kind: 'tree',
    id,
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Section review tree',
    acl: {
      owner: {
        label: 'Owner',
        capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
      },
      editor: {label: 'Editor', capabilities: ['read', 'comment', 'edit']},
      reviewer: {label: 'Reviewer', capabilities: ['read', 'comment', 'review']},
      viewer: {label: 'Viewer', capabilities: ['read']},
    },
    authoring: {
      presence: 'optional',
      removal: 'subtree',
      addChildren: 'any',
      minChildren: 0,
      maxChildren: null,
      renamable: true,
      movable: {reorder: true, reparent: true},
    },
    workflow: {id: 'flowdoc/single-review', version: 1},
    sectionTypes: {
      root: {
        label: 'Root',
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'none',
      },
      overview: {
        label: 'Overview',
        content: {kind: 'document'},
        blocks: [
          {
            key: 'summary',
            type: 'paragraph',
            label: 'Summary',
            required: true,
            instructions: 'Summarize the work.',
          },
        ],
        checks: [
          {
            id: 'summary_filled',
            kind: 'block_filled',
            block: 'summary',
            message: 'The summary must be filled in before submission.',
          },
        ],
        review: 'required',
      },
      details: {
        label: 'Details',
        content: {kind: 'document'},
        blocks: [
          {
            key: 'items',
            type: 'table',
            label: 'Items',
            required: true,
            instructions: 'List at least one item and its owner.',
            table: {columns: ['Item', 'Owner']},
          },
        ],
        checks: [],
        review: 'optional',
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'root',
        label: 'Tree',
        authoring: {
          presence: 'required',
          removal: 'forbid',
          addChildren: 'any',
          minChildren: 0,
          maxChildren: null,
          renamable: true,
          movable: {reorder: false, reparent: false},
        },
        children: [
          {
            key: 'overview',
            type: 'overview',
            label: 'Overview',
            authoring: {presence: 'required'},
            children: [],
          },
        ],
      },
    },
  };
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  template = await publishTemplate({manifest: manifest(), scope: 'deployment'});
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const ids = [...treeIds];
  const content = await pool.query<{content_document_id: string}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = ANY($1::text[]) AND content_document_id IS NOT NULL`,
    [ids],
  );
  const contentIds = content.rows.map((row) => row.content_document_id);
  await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_section_block_lock_events WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_review_events WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_section_signoffs WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[]) OR id = ANY($2::text[])', [
    ids,
    contentIds,
  ]);
  await pool.query('DELETE FROM templates WHERE template_id = ANY($1::text[])', [[...templateIds]]);
  await pool.end();
});

type ReviewTree = {
  documentId: string;
  rootId: string;
  overviewNodeId: string;
  contentDocumentId: string;
  summaryBlockId: string;
  treeVersion: number;
  bus: MemoryTreeEventBus;
};

async function newTree(): Promise<ReviewTree> {
  const documentId = randomUUID();
  treeIds.add(documentId);
  const bus = new MemoryTreeEventBus();
  await bus.start();
  const created = await instantiateTree({
    id: documentId,
    bucket: 'default',
    key: `tree-review/${documentId}`,
    title: 'Review tree',
    owner,
    actor: author,
    template,
    bus,
  });
  const overviewNodeId = created.placementMap.overview!;
  const target = await pool.query<{
    content_document_id: string;
    block_id: string;
  }>(
    `SELECT n.content_document_id, b.block_id
       FROM document_nodes n
       JOIN tree_section_blocks b ON b.node_id = n.id
      WHERE n.document_id = $1 AND n.id = $2 AND b.block_key = 'summary'`,
    [documentId, overviewNodeId],
  );
  const row = target.rows[0]!;
  return {
    documentId,
    rootId: created.rootId,
    overviewNodeId,
    contentDocumentId: row.content_document_id,
    summaryBlockId: row.block_id,
    treeVersion: created.treeVersion,
    bus,
  };
}

async function requirement(tree: ReviewTree) {
  const loaded = await loadReviewTree(pool, tree.documentId);
  return loadSectionRequirement(loaded, tree.overviewNodeId, {
    claims: reviewerClaims,
    actor: reviewer,
  });
}

async function currentDigest(tree: ReviewTree): Promise<string> {
  return (await requirement(tree)).digest;
}

async function setSummary(tree: ReviewTree, text: string): Promise<void> {
  const state = await readStoredState(tree.contentDocumentId, pool);
  if (state === null) throw new Error('Section content state missing');
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, tree.contentDocumentId);
  try {
    editor.update(
      () => {
        for (const node of $getRoot().getChildren()) {
          if ($getBlockId(node) === tree.summaryBlockId && $isElementNode(node)) {
            node.clear();
            node.append($createTextNode(text));
          }
        }
      },
      {discrete: true},
    );
    await documentPersistence.storeRevision({
      documentId: tree.contentDocumentId,
      state: Y.encodeStateAsUpdate(doc),
      instanceId: 'section-review-test',
      history: {
        actor: author,
        actors: [author],
        summary: 'Edit the section summary',
      },
    });
  } finally {
    bound.dispose();
    doc.destroy();
  }
}

async function submitForTest(tree: ReviewTree): Promise<void> {
  await submitSection({
    documentId: tree.documentId,
    nodeId: tree.overviewNodeId,
    expectedDigest: await currentDigest(tree),
    actor: author,
    claims: authorClaims,
  });
}

async function acceptSectionForTest(tree: ReviewTree): Promise<void> {
  await submitForTest(tree);
  await acceptSection({
    documentId: tree.documentId,
    nodeId: tree.overviewNodeId,
    expectedDigest: await currentDigest(tree),
    actor: reviewer,
    claims: reviewerClaims,
  });
}

describe.skipIf(!TEST_DATABASE_URL)('tree section review lifecycle', () => {
  it('submits and accepts a section only by a different principal', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    const expectedDigest = await currentDigest(tree);

    const submitted = await submitSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest,
      actor: author,
      claims: authorClaims,
    });
    expect(submitted.state).toBe('submitted');

    await expect(
      acceptSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest,
        actor: author,
        claims: reviewerClaims,
      }),
    ).rejects.toMatchObject({status: 403, code: 'SelfApproval'});

    const accepted = await acceptSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest,
      actor: reviewer,
      claims: reviewerClaims,
    });
    expect(accepted.state).toBe('accepted');

    const signoffs = await pool.query<{decision: string; digest: string}>(
      `SELECT decision, digest FROM tree_section_signoffs
        WHERE tree_document_id = $1`,
      [tree.documentId],
    );
    expect(signoffs.rows).toHaveLength(1);
    expect(signoffs.rows[0]).toMatchObject({decision: 'accept', digest: expectedDigest});
    await tree.bus.stop();
  });

  it('requires canonical edit authority to submit', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Reviewer cannot submit');
    const expectedDigest = await currentDigest(tree);
    await expect(
      submitSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest,
        actor: reviewer,
        claims: reviewerClaims,
      }),
    ).rejects.toMatchObject({status: 403, code: 'EditDenied'});
    await tree.bus.stop();
  });

  it('appends a durable review stream event and publishes after commit', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    const notifications: Array<{
      documentId: string;
      eventSeq: number;
      treeVersion: number;
      invalidateRooms?: boolean;
    }> = [];
    tree.bus.subscribe((notification) => notifications.push(notification));

    await submitSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest: await currentDigest(tree),
      actor: author,
      claims: authorClaims,
      deps: {bus: tree.bus},
    });

    const rows = await pool.query<{
      type: string;
      tree_version: string;
      review_only: boolean;
    }>(
      `SELECT type, tree_version, review_only
         FROM document_tree_events
        WHERE document_id = $1 AND type = 'tree.changed'
        ORDER BY event_seq`,
      [tree.documentId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      type: 'tree.changed',
      tree_version: String(tree.treeVersion),
      review_only: true,
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      documentId: tree.documentId,
      treeVersion: tree.treeVersion,
      invalidateRooms: false,
    });
    await tree.bus.stop();
  });

  it('requires a reason to return and appends history', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    await submitForTest(tree);
    const expectedDigest = await currentDigest(tree);

    await expect(
      returnSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest,
        actor: reviewer,
        claims: reviewerClaims,
        reason: '   ',
      }),
    ).rejects.toMatchObject({status: 422, code: 'ReasonRequired'});

    const returned = await returnSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest,
      actor: reviewer,
      claims: reviewerClaims,
      reason: 'Fix the owner column.',
    });
    expect(returned.state).toBe('returned');

    const signoffs = await pool.query<{decision: string; reason: string}>(
      `SELECT decision, reason FROM tree_section_signoffs
        WHERE tree_document_id = $1 ORDER BY seq`,
      [tree.documentId],
    );
    expect(signoffs.rows.at(-1)).toEqual({
      decision: 'return',
      reason: 'Fix the owner column.',
    });
    await tree.bus.stop();
  });

  it('keeps an edit-then-undo invalidated after acceptance', async () => {
    const tree = await newTree();
    await setSummary(tree, 'original');
    await acceptSectionForTest(tree);

    await setSummary(tree, 'changed');
    expect((await requirement(tree)).state).toBe('changed');

    await setSummary(tree, 'original');
    expect((await requirement(tree)).state).toBe('changed');
    await tree.bus.stop();
  });

  it('reopens an accepted section and clears acceptance', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    await acceptSectionForTest(tree);

    const reopened = await reopenSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      actor: reviewer,
      claims: reviewerClaims,
      reason: 'New evidence',
    });
    expect(reopened.state).toBe('changed');
    expect((await requirement(tree)).state).toBe('changed');
    await tree.bus.stop();
  });

  it('rejects a digest mismatch with 409', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    await expect(
      submitSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: 'not-the-current-digest',
        actor: author,
        claims: authorClaims,
      }),
    ).rejects.toMatchObject({status: 409, code: 'SectionChanged'});
    await tree.bus.stop();
  });

  it('rejects submission while a blocking check fails', async () => {
    const tree = await newTree();
    await expect(
      submitSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: await currentDigest(tree),
        actor: author,
        claims: authorClaims,
      }),
    ).rejects.toMatchObject({status: 409, code: 'RequirementsNotMet'});
    await tree.bus.stop();
  });

  it('rejects every transition in a tree without a workflow', async () => {
    const {ensureBuiltInTreeTemplates} = await import('../templates/default-tree.js');
    const records = await ensureBuiltInTreeTemplates();
    const documentId = randomUUID();
    treeIds.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const created = await instantiateTree({
      id: documentId,
      bucket: 'default',
      key: `tree-review-blank/${documentId}`,
      title: 'Blank review tree',
      owner,
      actor: author,
      template: records.blankTree,
      bus,
    });
    const nodeId = created.rootId;
    const base = {
      documentId,
      nodeId,
      expectedDigest: 'unused',
      actor: reviewer,
      claims: reviewerClaims,
    };
    await expect(submitSection(base)).rejects.toMatchObject({status: 409});
    await expect(acceptSection(base)).rejects.toMatchObject({status: 409});
    await expect(returnSection({...base, reason: 'No'})).rejects.toMatchObject({status: 409});
    await expect(reopenSection({...base, reason: 'No'})).rejects.toMatchObject({status: 409});
    await bus.stop();
  });

  it('requires the review capability to accept', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    await submitForTest(tree);
    await expect(
      acceptSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: await currentDigest(tree),
        actor: {id: 'review-editor', name: 'Editor'},
        claims: authorClaims,
      }),
    ).rejects.toMatchObject({status: 403, code: 'ReviewDenied'});
    await tree.bus.stop();
  });

  it('rejects a submitter who is not the last author but submitted the section', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    await submitSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest: await currentDigest(tree),
      actor: reviewer,
      claims: authorClaims,
    });
    await expect(
      acceptSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: await currentDigest(tree),
        actor: reviewer,
        claims: reviewerClaims,
      }),
    ).rejects.toMatchObject({status: 403, code: 'SelfApproval'});
    await tree.bus.stop();
  });

  it('rejects acceptance after a post-submit edit even with the new digest', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Submitted text');
    const submittedDigest = await currentDigest(tree);
    await submitSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest: submittedDigest,
      actor: author,
      claims: authorClaims,
    });

    await setSummary(tree, 'Edited after submission');
    const editedDigest = await currentDigest(tree);
    expect(editedDigest).not.toBe(submittedDigest);

    await expect(
      acceptSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: editedDigest,
        actor: reviewer,
        claims: reviewerClaims,
      }),
    ).rejects.toMatchObject({status: 409, code: 'SectionSubmissionStale'});
    await expect(
      acceptSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: submittedDigest,
        actor: reviewer,
        claims: reviewerClaims,
      }),
    ).rejects.toMatchObject({status: 409, code: 'SectionSubmissionStale'});
    await tree.bus.stop();
  });

  it('re-evaluates submission requirements when accepting', async () => {
    const tree = await newTree();
    const digest = await currentDigest(tree);
    // Simulate a submit that bypassed submitSection's guards; accept must not
    // trust the submitted state alone.
    await pool.query(
      `INSERT INTO tree_review_events
         (tree_document_id, node_ids, transition, from_state, to_state,
          guard_results, decision_context, actor_id, actor_name, reason)
       VALUES ($1, ARRAY[$2]::text[], 'submit', 'draft', 'submitted',
               '{}'::jsonb, jsonb_build_object('digest', $3::text),
               $4, $5, NULL)`,
      [tree.documentId, tree.overviewNodeId, digest, author.id, author.name],
    );

    await expect(
      acceptSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: digest,
        actor: reviewer,
        claims: reviewerClaims,
      }),
    ).rejects.toMatchObject({status: 409, code: 'RequirementsNotMet'});
    await tree.bus.stop();
  });

  it('rejects submit from submitted and accepted states', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    const digest = await currentDigest(tree);
    await submitSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest: digest,
      actor: author,
      claims: authorClaims,
    });
    await expect(
      submitSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: digest,
        actor: author,
        claims: authorClaims,
      }),
    ).rejects.toMatchObject({status: 409, code: 'SectionStateConflict'});

    await acceptSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest: digest,
      actor: reviewer,
      claims: reviewerClaims,
    });
    await expect(
      submitSection({
        documentId: tree.documentId,
        nodeId: tree.overviewNodeId,
        expectedDigest: digest,
        actor: author,
        claims: authorClaims,
      }),
    ).rejects.toMatchObject({status: 409, code: 'SectionStateConflict'});
    await tree.bus.stop();
  });

  it('invalidates acceptance when the accepted workflow identity changes', async () => {
    const tree = await newTree();
    await setSummary(tree, 'Ready for review');
    await acceptSectionForTest(tree);
    expect((await requirement(tree)).state).toBe('accepted');

    await pool.query(
      `UPDATE tree_section_signoffs SET workflow_version = 2
        WHERE tree_document_id = $1 AND node_id = $2`,
      [tree.documentId, tree.overviewNodeId],
    );
    expect((await requirement(tree)).state).toBe('changed');
    await tree.bus.stop();
  });

  it('records the supplied author on service-created content and blocks their acceptance', async () => {
    const service: Actor = {id: 'service-account', name: 'Service Account'};
    const secondReviewer: Actor = {
      id: 'review-second',
      name: 'Second Reviewer',
    };
    const prefilledId = `test/section-review-prefilled-${randomUUID()}`;
    templateIds.add(prefilledId);
    const prefilled = manifest();
    prefilled.id = prefilledId;
    prefilled.sectionTypes.overview!.blocks[0]!.initialText =
      'Created by the supplied author';
    const serviceTemplate = await publishTemplate({
      manifest: prefilled,
      scope: 'deployment',
    });

    const documentId = randomUUID();
    treeIds.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-service/${documentId}`,
        title: 'Service-created tree',
        owner: author,
        actor: service,
        template: serviceTemplate,
        bus,
      });
      const nodeId = created.placementMap.overview!;
      const loaded = await loadReviewTree(pool, documentId);
      const digest = (await loadSectionRequirement(loaded, nodeId)).digest;

      await submitSection({
        documentId,
        nodeId,
        expectedDigest: digest,
        actor: reviewer,
        claims: authorClaims,
      });
      await expect(
        acceptSection({
          documentId,
          nodeId,
          expectedDigest: digest,
          actor: author,
          claims: reviewerClaims,
        }),
      ).rejects.toMatchObject({status: 403, code: 'SelfApproval'});

      await expect(
        acceptSection({
          documentId,
          nodeId,
          expectedDigest: digest,
          actor: secondReviewer,
          claims: reviewerClaims,
        }),
      ).resolves.toMatchObject({state: 'accepted'});
    } finally {
      await bus.stop();
    }
  });
});
