import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {$getBlockId} from '@lexical/extension';
import {$getRoot, $isElementNode} from 'lexical';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import * as Y from 'yjs';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {readStoredState} from '../document-store.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {publishTemplate} from '../templates/db.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {
  ownerClaims,
  reviewAuthor,
  reviewManifest,
  reviewOwner,
  reviewReviewer,
  reviewerClaims,
  setReviewSummary,
} from './review.test-helpers.js';
import {loadReviewTree, loadSectionRequirement} from './review-db.js';
import {acceptSection, submitSection} from './section-review.js';
import {acceptTree} from './tree-review.js';
import {applyTreeTemplate, previewTreeTemplate} from './upgrade.js';

const run = randomUUID();
const actor: Actor = {id: 'upgrade-actor', name: 'Upgrade Actor'};
const claims = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const documents = new Set<string>();
const templateIds = new Set<string>();
let current: TemplateRecord;
let target: TemplateRecord;

function manifest(version: string, withAppendix: boolean): TreeTemplateManifest {
  const id = `test/upgrade-${run}`;
  templateIds.add(id);
  return {
    schema: 1,
    kind: 'tree',
    id,
    version,
    defaultLocale: 'en',
    label: 'Upgrade tree',
    acl: {
      owner: {
        label: 'Owner',
        capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
      },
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
    sectionTypes: {
      section: {
        label: 'Section',
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'none',
      },
      details: {
        label: 'Details',
        content: {kind: 'document'},
        blocks: [{
          key: 'items',
          type: 'table',
          label: 'Items',
          required: true,
          instructions: 'List the items.',
          table: {columns: ['Item', 'Owner']},
        }],
        checks: [],
        review: 'none',
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'section',
        label: 'Root',
        authoring: {
          presence: 'required',
          removal: 'forbid',
          addChildren: 'any',
          minChildren: 0,
          maxChildren: null,
          renamable: true,
          movable: {reorder: false, reparent: false},
        },
        children: withAppendix ? [{
          key: 'appendix',
          type: 'details',
          label: 'Appendix',
          authoring: {presence: 'required'},
          children: [],
        }] : [],
      },
    },
  };
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  current = await publishTemplate({
    manifest: manifest('1.0.0', false),
    scope: 'deployment',
  });
  target = await publishTemplate({
    manifest: manifest('1.1.0', true),
    scope: 'deployment',
  });
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const ids = [...documents];
  const content = await pool.query<{content_document_id: string}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = ANY($1::text[]) AND content_document_id IS NOT NULL`,
    [ids],
  );
  await pool.query('DELETE FROM tree_section_block_lock_events WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_review_events WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_section_signoffs WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
    [...ids, ...content.rows.map((row) => row.content_document_id)],
  ]);
  await pool.query('DELETE FROM templates WHERE template_id = ANY($1::text[])', [[...templateIds]]);
  await pool.end();
});

async function tree(): Promise<{documentId: string; rootId: string; bus: MemoryTreeEventBus}> {
  const documentId = randomUUID();
  documents.add(documentId);
  const bus = new MemoryTreeEventBus();
  await bus.start();
  const created = await instantiateTree({
    id: documentId,
    bucket: 'default',
    key: `tree-upgrade/${documentId}`,
    title: 'Upgrade tree',
    owner: actor,
    actor,
    template: current,
    bus,
  });
  return {documentId, rootId: created.rootId, bus};
}

async function readBlockText(
  contentDocumentId: string,
  blockId: string,
): Promise<string> {
  const state = await readStoredState(contentDocumentId, pool);
  if (state === null) throw new Error('Section content state missing');
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, contentDocumentId);
  try {
    return editor.read('latest', () => {
      for (const node of $getRoot().getChildren()) {
        if ($getBlockId(node) === blockId && $isElementNode(node)) {
          return node.getTextContent();
        }
      }
      return '';
    });
  } finally {
    bound.dispose();
    doc.destroy();
  }
}

async function acceptOverviewSection(input: {
  documentId: string;
  nodeId: string;
}): Promise<void> {
  const target = await pool.query<{
    content_document_id: string;
    block_id: string;
  }>(
    `SELECT n.content_document_id, b.block_id
       FROM document_nodes n JOIN tree_section_blocks b ON b.node_id = n.id
      WHERE n.document_id = $1 AND n.id = $2 AND b.block_key = 'summary'`,
    [input.documentId, input.nodeId],
  );
  const contentDocumentId = target.rows[0]!.content_document_id;
  const summaryBlockId = target.rows[0]!.block_id;
  await setReviewSummary({contentDocumentId, summaryBlockId}, 'Ready for review');
  const loaded = await loadReviewTree(pool, input.documentId);
  const digest = (await loadSectionRequirement(loaded, input.nodeId)).digest;
  await submitSection({
    documentId: input.documentId,
    nodeId: input.nodeId,
    expectedDigest: digest,
    actor: reviewAuthor,
    claims: {role: 'editor', scope: 'tree-wide', binding: {}},
  });
  await acceptSection({
    documentId: input.documentId,
    nodeId: input.nodeId,
    expectedDigest: digest,
    actor: reviewReviewer,
    claims: reviewerClaims,
  });
}

describe.skipIf(!TEST_DATABASE_URL)('tree template upgrade', () => {
  it('seeds section block rows for a newly added structured section', async () => {
    const {documentId, bus} = await tree();
    const preview = await previewTreeTemplate({
      documentId,
      templateVersion: target.version,
      claims,
    });
    const applied = await applyTreeTemplate({
      documentId,
      templateVersion: target.version,
      planHash: preview.planHash,
      baseVersion: 1,
      actor,
      claims,
      bus,
    });
    await bus.stop();

    expect(applied.treeVersion).toBe(2);
    const added = await pool.query<{id: string}>(
      `SELECT id FROM document_nodes
        WHERE document_id = $1 AND placement_key = 'appendix'`,
      [documentId],
    );
    expect(added.rows).toHaveLength(1);
    const blocks = await pool.query<{block_key: string}>(
      `SELECT block_key FROM tree_section_blocks
        WHERE tree_document_id = $1 AND node_id = $2 ORDER BY ordinal`,
      [documentId, added.rows[0]!.id],
    );
    expect(blocks.rows.map((row) => row.block_key)).toEqual(['items']);

    const snapshot = await pool.query<{
      snapshot: {nodes: Array<{id: string; blocks: Array<{blockKey: string}>}>};
    }>(
      `SELECT snapshot FROM document_tree_snapshots
        WHERE document_id = $1 AND tree_version = 2`,
      [documentId],
    );
    expect(snapshot.rows[0]?.snapshot.nodes.find(
      (node) => node.id === added.rows[0]!.id,
    )?.blocks.map((block) => block.blockKey)).toEqual(['items']);
  });

  it('rejects a stale plan hash without changing the tree', async () => {
    const {documentId, bus} = await tree();
    await expect(applyTreeTemplate({
      documentId,
      templateVersion: target.version,
      planHash: 'sha256:deadbeef',
      baseVersion: 1,
      actor,
      claims,
      bus,
    })).rejects.toMatchObject({code: 'TreeTemplateUpgradePlanConflict'});
    await bus.stop();
    expect(await pool.query(
      `SELECT tree_version FROM document_trees WHERE document_id = $1`,
      [documentId],
    )).toMatchObject({rows: [{tree_version: '1'}]});
  });

  it('marks an accepted section changed when its blocks/checks change', async () => {
    const templateId = `test/upgrade-review-${randomUUID()}`;
    templateIds.add(templateId);
    const currentManifest = reviewManifest(templateId);
    const targetManifest = structuredClone(currentManifest);
    targetManifest.version = '1.1.0';
    targetManifest.sectionTypes.overview!.blocks[0]!.label = 'Updated summary';
    targetManifest.sectionTypes.overview!.checks[0]!.message =
      'Updated summary requirement.';
    const reviewCurrent = await publishTemplate({
      manifest: currentManifest,
      scope: 'deployment',
    });
    const reviewTarget = await publishTemplate({
      manifest: targetManifest,
      scope: 'deployment',
    });
    const documentId = randomUUID();
    documents.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-upgrade-review/${documentId}`,
        title: 'Upgrade review tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template: reviewCurrent,
        bus,
      });
      const overviewNodeId = created.placementMap.overview!;
      const targetRow = await pool.query<{
        content_document_id: string;
        block_id: string;
      }>(
        `SELECT n.content_document_id, b.block_id
           FROM document_nodes n JOIN tree_section_blocks b ON b.node_id = n.id
          WHERE n.document_id = $1 AND n.id = $2 AND b.block_key = 'summary'`,
        [documentId, overviewNodeId],
      );
      const contentDocumentId = targetRow.rows[0]!.content_document_id;
      const summaryBlockId = targetRow.rows[0]!.block_id;
      await setReviewSummary({contentDocumentId, summaryBlockId}, 'Ready for review');
      const loaded = await loadReviewTree(pool, documentId);
      const digest = (await loadSectionRequirement(loaded, overviewNodeId)).digest;
      await submitSection({
        documentId,
        nodeId: overviewNodeId,
        expectedDigest: digest,
        actor: reviewAuthor,
        claims: {role: 'editor', scope: 'tree-wide', binding: {}},
      });
      await acceptSection({
        documentId,
        nodeId: overviewNodeId,
        expectedDigest: digest,
        actor: reviewReviewer,
        claims: reviewerClaims,
      });

      const preview = await previewTreeTemplate({
        documentId,
        templateVersion: reviewTarget.version,
        claims,
      });
      expect(preview.sectionChanges.some(
        (change) =>
          change.nodeId === overviewNodeId &&
          (change.checksChanged || change.blocksUpdated.length > 0),
      )).toBe(true);
      const before = await pool.query<{block_id: string}>(
        `SELECT block_id FROM tree_section_blocks
          WHERE node_id = $1 AND block_key = 'summary'`,
        [overviewNodeId],
      );
      await applyTreeTemplate({
        documentId,
        templateVersion: reviewTarget.version,
        planHash: preview.planHash,
        baseVersion: 1,
        actor,
        claims,
        bus,
      });
      const after = await pool.query<{block_id: string; label: string}>(
        `SELECT block_id, label FROM tree_section_blocks
          WHERE node_id = $1 AND block_key = 'summary'`,
        [overviewNodeId],
      );
      expect(after.rows[0]?.block_id).toBe(before.rows[0]?.block_id);
      expect(after.rows[0]?.label).toBe('Updated summary');
      const events = await pool.query<{transition: string}>(
        `SELECT transition FROM tree_review_events
          WHERE tree_document_id = $1 ORDER BY seq`,
        [documentId],
      );
      expect(events.rows.map((row) => row.transition)).toContain('changed');
      const treeRow = await pool.query<{acceptance_invalidated_at: string | null}>(
        `SELECT acceptance_invalidated_at FROM document_trees
          WHERE document_id = $1`,
        [documentId],
      );
      expect(treeRow.rows[0]?.acceptance_invalidated_at).not.toBeNull();
    } finally {
      await bus.stop();
    }
  });

  it('retires a removed block row but keeps the content bytes', async () => {
    const templateId = `test/upgrade-retire-${randomUUID()}`;
    templateIds.add(templateId);
    const currentManifest = reviewManifest(templateId);
    currentManifest.sectionTypes.overview!.blocks.push({
      key: 'legacy',
      type: 'paragraph',
      label: 'Legacy',
      required: false,
      instructions: 'Legacy block.',
    });
    const targetManifest = structuredClone(currentManifest);
    targetManifest.version = '1.1.0';
    targetManifest.sectionTypes.overview!.blocks =
      targetManifest.sectionTypes.overview!.blocks.filter(
        (block) => block.key !== 'legacy',
      );
    const currentTemplate = await publishTemplate({
      manifest: currentManifest,
      scope: 'deployment',
    });
    const targetTemplate = await publishTemplate({
      manifest: targetManifest,
      scope: 'deployment',
    });
    const documentId = randomUUID();
    documents.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-upgrade-retire/${documentId}`,
        title: 'Upgrade retire tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template: currentTemplate,
        bus,
      });
      const overviewNodeId = created.placementMap.overview!;
      const row = await pool.query<{
        content_document_id: string;
        block_id: string;
      }>(
        `SELECT n.content_document_id, b.block_id
           FROM document_nodes n JOIN tree_section_blocks b ON b.node_id = n.id
          WHERE n.document_id = $1 AND n.id = $2 AND b.block_key = 'legacy'`,
        [documentId, overviewNodeId],
      );
      const contentDocumentId = row.rows[0]!.content_document_id;
      const legacyBlockId = row.rows[0]!.block_id;
      await setReviewSummary(
        {contentDocumentId, summaryBlockId: legacyBlockId},
        'Keep these bytes',
      );

      const preview = await previewTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        claims,
      });
      expect(
        preview.sectionChanges.find((change) => change.nodeId === overviewNodeId)
          ?.blocksRemoved,
      ).toContain('legacy');
      await applyTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        planHash: preview.planHash,
        baseVersion: 1,
        actor,
        claims,
        bus,
      });

      const retired = await pool.query<{count: string}>(
        `SELECT count(*)::text AS count FROM tree_section_blocks
          WHERE node_id = $1 AND block_key = 'legacy'`,
        [overviewNodeId],
      );
      expect(retired.rows[0]?.count).toBe('0');
      expect(await readBlockText(contentDocumentId, legacyBlockId)).toBe(
        'Keep these bytes',
      );
      const content = await pool.query<{content_document_id: string}>(
        `SELECT content_document_id FROM document_tree_content
          WHERE tree_document_id = $1 AND content_document_id = $2`,
        [documentId, contentDocumentId],
      );
      expect(content.rows[0]?.content_document_id).toBe(contentDocumentId);
    } finally {
      await bus.stop();
    }
  });

  it('fails closed when a live block key cannot be resolved', async () => {
    const templateId = `test/upgrade-unknown-block-${randomUUID()}`;
    templateIds.add(templateId);
    const currentManifest = reviewManifest(templateId);
    const targetManifest = structuredClone(currentManifest);
    targetManifest.version = '1.1.0';
    const currentTemplate = await publishTemplate({
      manifest: currentManifest,
      scope: 'deployment',
    });
    const targetTemplate = await publishTemplate({
      manifest: targetManifest,
      scope: 'deployment',
    });
    const documentId = randomUUID();
    documents.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-upgrade-unknown-block/${documentId}`,
        title: 'Upgrade unknown block tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template: currentTemplate,
        bus,
      });
      const overviewNodeId = created.placementMap.overview!;
      await pool.query(
        `INSERT INTO tree_section_blocks
           (tree_document_id, node_id, block_id, block_key, block_type, ordinal,
            required, readonly, locked, label, instructions, placement,
            section_type_key)
         VALUES ($1, $2, $3, 'ghost', 'paragraph', 99, false, false, false,
                 '{"en":"Ghost"}'::jsonb, NULL, 'overview', 'overview')`,
        [documentId, overviewNodeId, randomUUID()],
      );

      const preview = await previewTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        claims,
      });
      expect(
        preview.conflicts.some(
          (conflict) =>
            conflict.code === 'unknown-block-key' &&
            conflict.nodeId === overviewNodeId,
        ),
      ).toBe(true);
      await expect(
        applyTreeTemplate({
          documentId,
          templateVersion: targetTemplate.version,
          planHash: preview.planHash,
          baseVersion: 1,
          actor,
          claims,
          bus,
        }),
      ).rejects.toMatchObject({code: 'TreeTemplateUpgradeConflict'});
      const version = await pool.query<{tree_version: string}>(
        `SELECT tree_version FROM document_trees WHERE document_id = $1`,
        [documentId],
      );
      expect(version.rows[0]?.tree_version).toBe('1');
    } finally {
      await bus.stop();
    }
  });

  it('invalidates an accepted section when a placement moves or reorders', async () => {
    const templateId = `test/upgrade-move-${randomUUID()}`;
    templateIds.add(templateId);
    const currentManifest = reviewManifest(templateId);
    const targetManifest = structuredClone(currentManifest);
    targetManifest.version = '1.1.0';
    targetManifest.tree.root.children.unshift({
      key: 'details-first',
      type: 'details',
      label: 'Details first',
      authoring: {presence: 'optional', initial: 'included'},
      children: [],
    });
    const currentTemplate = await publishTemplate({
      manifest: currentManifest,
      scope: 'deployment',
    });
    const targetTemplate = await publishTemplate({
      manifest: targetManifest,
      scope: 'deployment',
    });
    const documentId = randomUUID();
    documents.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-upgrade-move/${documentId}`,
        title: 'Upgrade move tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template: currentTemplate,
        bus,
      });
      const overviewNodeId = created.placementMap.overview!;
      await acceptOverviewSection({documentId, nodeId: overviewNodeId});

      const preview = await previewTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        claims,
      });
      expect(preview.diff.moved).toContain(overviewNodeId);
      expect(
        preview.sectionChanges.find(
          (change) => change.nodeId === overviewNodeId,
        )?.structureChanged,
      ).toBe(true);
      await applyTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        planHash: preview.planHash,
        baseVersion: 1,
        actor,
        claims,
        bus,
      });

      const changed = await pool.query<{node_ids: string[]}>(
        `SELECT node_ids FROM tree_review_events
          WHERE tree_document_id = $1 AND transition = 'changed'`,
        [documentId],
      );
      expect(
        changed.rows.flatMap((row) => row.node_ids),
      ).toContain(overviewNodeId);
      const restored = await loadReviewTree(pool, documentId);
      expect(
        (await loadSectionRequirement(restored, overviewNodeId)).state,
      ).toBe('changed');
    } finally {
      await bus.stop();
    }
  });

  it('invalidates an accepted section when its section type changes', async () => {
    const templateId = `test/upgrade-retype-${randomUUID()}`;
    templateIds.add(templateId);
    const currentManifest = reviewManifest(templateId);
    const targetManifest = structuredClone(currentManifest);
    targetManifest.version = '1.1.0';
    targetManifest.tree.root.children[0]!.type = 'note';
    const currentTemplate = await publishTemplate({
      manifest: currentManifest,
      scope: 'deployment',
    });
    const targetTemplate = await publishTemplate({
      manifest: targetManifest,
      scope: 'deployment',
    });
    const documentId = randomUUID();
    documents.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-upgrade-retype/${documentId}`,
        title: 'Upgrade retype tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template: currentTemplate,
        bus,
      });
      const overviewNodeId = created.placementMap.overview!;
      await acceptOverviewSection({documentId, nodeId: overviewNodeId});

      const preview = await previewTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        claims,
      });
      expect(
        preview.sectionChanges.find(
          (change) => change.nodeId === overviewNodeId,
        )?.structureChanged,
      ).toBe(true);
      await applyTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        planHash: preview.planHash,
        baseVersion: 1,
        actor,
        claims,
        bus,
      });

      const node = await pool.query<{section_type_key: string}>(
        `SELECT section_type_key FROM document_nodes
          WHERE document_id = $1 AND id = $2`,
        [documentId, overviewNodeId],
      );
      expect(node.rows[0]?.section_type_key).toBe('note');
      const changed = await pool.query<{node_ids: string[]}>(
        `SELECT node_ids FROM tree_review_events
          WHERE tree_document_id = $1 AND transition = 'changed'`,
        [documentId],
      );
      expect(
        changed.rows.flatMap((row) => row.node_ids),
      ).toContain(overviewNodeId);
      const restored = await loadReviewTree(pool, documentId);
      expect(
        (await loadSectionRequirement(restored, overviewNodeId)).state,
      ).toBe('changed');
    } finally {
      await bus.stop();
    }
  });

  it('invalidates an accepted tree when the target only adds a section', async () => {
    const templateId = `test/upgrade-add-${randomUUID()}`;
    templateIds.add(templateId);
    const currentManifest = reviewManifest(templateId);
    const targetManifest = structuredClone(currentManifest);
    targetManifest.version = '1.1.0';
    targetManifest.sectionTypes.silent = {
      label: 'Silent',
      content: {kind: 'document'},
      blocks: [],
      checks: [],
      review: 'none',
    };
    targetManifest.tree.root.children.push({
      key: 'silent',
      type: 'silent',
      label: 'Silent',
      authoring: {presence: 'optional', initial: 'included'},
      children: [],
    });
    const currentTemplate = await publishTemplate({
      manifest: currentManifest,
      scope: 'deployment',
    });
    const targetTemplate = await publishTemplate({
      manifest: targetManifest,
      scope: 'deployment',
    });
    const documentId = randomUUID();
    documents.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-upgrade-add/${documentId}`,
        title: 'Upgrade add tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template: currentTemplate,
        bus,
      });
      await acceptOverviewSection({
        documentId,
        nodeId: created.placementMap.overview!,
      });
      await acceptTree({
        documentId,
        actor: reviewOwner,
        claims: ownerClaims,
      });

      const preview = await previewTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        claims,
      });
      expect(preview.diff.added).toContain('silent');
      expect(
        preview.sectionChanges.some(
          (change) => change.nodeId === '__add-silent',
        ),
      ).toBe(false);
      await applyTreeTemplate({
        documentId,
        templateVersion: targetTemplate.version,
        planHash: preview.planHash,
        baseVersion: 1,
        actor,
        claims,
        bus,
      });

      const treeRow = await pool.query<{
        acceptance_invalidated_at: string | null;
      }>(
        `SELECT acceptance_invalidated_at FROM document_trees
          WHERE document_id = $1`,
        [documentId],
      );
      expect(treeRow.rows[0]?.acceptance_invalidated_at).not.toBeNull();
    } finally {
      await bus.stop();
    }
  });
});
