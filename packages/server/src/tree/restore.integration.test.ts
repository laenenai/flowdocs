import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import type {TemplateRecord} from '../templates/types.js';
import {addTreeNode, type AuthoringInput} from './authoring.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {moveNode} from './move.js';
import {restoreTreeVersion} from './restore.js';
import {
  reviewAuthor,
  reviewManifest,
  reviewOwner,
  reviewReviewer,
  reviewerClaims,
  setReviewSummary,
} from './review.test-helpers.js';
import {acceptSection, submitSection} from './section-review.js';
import {loadReviewTree, loadSectionRequirement} from './review-db.js';

const owner = {id: 'restore-owner', name: 'Restore Owner'};
const actor: Actor = {id: 'restore-actor', name: 'Restore Actor'};
const ownerClaims = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const viewerClaims = {role: 'viewer', scope: 'tree-wide', binding: {}} as const;
const treeIds: string[] = [];
const templateIds = new Set<string>();
let records: Awaited<ReturnType<typeof ensureBuiltInTreeTemplates>>;

beforeAll(async () => {
  records = await ensureBuiltInTreeTemplates();
});

afterAll(async () => {
  const content = await pool.query<{content_document_id: string}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = ANY($1::text[]) AND content_document_id IS NOT NULL`,
    [treeIds],
  );
  await pool.query('DELETE FROM tree_section_block_lock_events WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM tree_review_events WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM tree_section_signoffs WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
    [...treeIds, ...content.rows.map((row) => row.content_document_id)],
  ]);
  await pool.query('DELETE FROM templates WHERE template_id = ANY($1::text[])', [[...templateIds]]);
  await pool.end();
});

function input(
  documentId: string,
  baseVersion: number,
  bus: MemoryTreeEventBus,
  claims: AuthoringInput['claims'] = ownerClaims,
): AuthoringInput {
  return {documentId, baseVersion, actor, claims, bus};
}

async function tree(template: TemplateRecord, bus: MemoryTreeEventBus) {
  const documentId = randomUUID();
  treeIds.push(documentId);
  const created = await instantiateTree({
    id: documentId,
    bucket: 'default',
    key: `tree-restore/${documentId}`,
    title: 'Restore tree',
    owner,
    actor,
    template,
    bus,
  });
  return {documentId, rootId: created.rootId};
}

describe.skipIf(!TEST_DATABASE_URL)('tree restore', () => {
  it('restores structure and section block rows from an earlier snapshot', async () => {
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const {documentId, rootId} = await tree(records.defaultTree, bus);
    const first = await addTreeNode({
      ...input(documentId, 1, bus),
      parentId: rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 0,
    });
    const second = await addTreeNode({
      ...input(documentId, 2, bus),
      parentId: rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 1,
    });
    await moveNode({
      ...input(documentId, 3, bus),
      nodeId: first.node.id,
      parentId: rootId,
      position: 1,
    });

    const restored = await restoreTreeVersion({
      documentId,
      version: 2,
      baseVersion: 4,
      actor,
      claims: ownerClaims,
      bus,
    });
    await bus.stop();

    expect(restored).toEqual({treeVersion: 5, restoredFrom: 2, noop: false});
    const nodes = await pool.query<{id: string; position: number}>(
      `SELECT id, position FROM document_nodes
        WHERE document_id = $1 ORDER BY parent_id NULLS FIRST, position`,
      [documentId],
    );
    expect(nodes.rows.some((row) => row.id === first.node.id)).toBe(true);
    expect(nodes.rows.some((row) => row.id === second.node.id)).toBe(false);

    const blocks = await pool.query<{block_key: string}>(
      `SELECT block_key FROM tree_section_blocks
        WHERE tree_document_id = $1 AND node_id = $2 ORDER BY ordinal`,
      [documentId, first.node.id],
    );
    expect(blocks.rows.map((row) => row.block_key)).toEqual(['items']);

    const snapshot = await pool.query<{
      snapshot: {nodes: Array<{id: string; blocks: Array<{blockKey: string}>}>};
    }>(
      `SELECT snapshot FROM document_tree_snapshots
        WHERE document_id = $1 AND tree_version = 5`,
      [documentId],
    );
    const restoredFirst = snapshot.rows[0]?.snapshot.nodes.find(
      (node) => node.id === first.node.id,
    );
    expect(restoredFirst?.blocks.map((block) => block.blockKey)).toEqual(['items']);
  });

  it('rejects a non-owner before changing the tree', async () => {
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const {documentId} = await tree(records.blankTree, bus);
    await expect(restoreTreeVersion({
      documentId,
      version: 1,
      baseVersion: 1,
      actor,
      claims: viewerClaims,
      bus,
    })).rejects.toMatchObject({code: 'TreeForbidden'});
    await bus.stop();
  });

  it('treats restoring the current structure as a no-op', async () => {
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const {documentId} = await tree(records.blankTree, bus);
    await expect(restoreTreeVersion({
      documentId,
      version: 1,
      baseVersion: 1,
      actor,
      claims: ownerClaims,
      bus,
    })).resolves.toEqual({treeVersion: 1, restoredFrom: 1, noop: true});
    await bus.stop();
  });

  it('restores structure, re-seeds blocks, and retains sign-off evidence', async () => {
    const templateId = `test/restore-review-${randomUUID()}`;
    templateIds.add(templateId);
    const template = await publishTemplate({
      manifest: reviewManifest(templateId),
      scope: 'deployment',
    });
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const documentId = randomUUID();
    treeIds.push(documentId);
    const created = await instantiateTree({
      id: documentId,
      bucket: 'default',
      key: `tree-restore-review/${documentId}`,
      title: 'Restore review tree',
      owner: reviewOwner,
      actor: reviewAuthor,
      template,
      bus,
    });
    const overviewNodeId = created.placementMap.overview!;
    const target = await pool.query<{content_document_id: string; block_id: string}>(
      `SELECT n.content_document_id, b.block_id
         FROM document_nodes n JOIN tree_section_blocks b ON b.node_id = n.id
        WHERE n.document_id = $1 AND n.id = $2 AND b.block_key = 'summary'`,
      [documentId, overviewNodeId],
    );
    const contentDocumentId = target.rows[0]!.content_document_id;
    const summaryBlockId = target.rows[0]!.block_id;
    await addTreeNode({
      ...input(documentId, 1, bus),
      parentId: created.rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 1,
    });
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
    const signoffBefore = await pool.query<{seq: string}>(
      `SELECT seq FROM tree_section_signoffs WHERE tree_document_id = $1 ORDER BY seq`,
      [documentId],
    );
    expect(signoffBefore.rows.length).toBeGreaterThan(0);

    await setReviewSummary({contentDocumentId, summaryBlockId}, 'Edited after acceptance');
    await restoreTreeVersion({
      documentId,
      version: 1,
      baseVersion: 2,
      actor: reviewAuthor,
      claims: ownerClaims,
      bus,
    });
    await bus.stop();

    const signoffAfter = await pool.query<{seq: string}>(
      `SELECT seq FROM tree_section_signoffs WHERE tree_document_id = $1 ORDER BY seq`,
      [documentId],
    );
    expect(signoffAfter.rows.map((row) => row.seq)).toEqual(
      signoffBefore.rows.map((row) => row.seq),
    );
    const blocks = await pool.query<{block_key: string}>(
      `SELECT block_key FROM tree_section_blocks WHERE node_id = $1 ORDER BY ordinal`,
      [overviewNodeId],
    );
    expect(blocks.rows[0]?.block_key).toBe('summary');
    const treeRow = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at FROM document_trees WHERE document_id = $1`,
      [documentId],
    );
    expect(treeRow.rows[0]?.acceptance_invalidated_at).not.toBeNull();
  });

  it('marks moved and removed accepted sections changed on restore', async () => {
    const templateId = `test/restore-structural-${randomUUID()}`;
    templateIds.add(templateId);
    const template = await publishTemplate({
      manifest: reviewManifest(templateId),
      scope: 'deployment',
    });
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const documentId = randomUUID();
    treeIds.push(documentId);
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-restore-structural/${documentId}`,
        title: 'Restore structural tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template,
        bus,
      });
      const overviewNodeId = created.placementMap.overview!;
      const overview = await pool.query<{
        content_document_id: string;
        block_id: string;
      }>(
        `SELECT n.content_document_id, b.block_id
           FROM document_nodes n JOIN tree_section_blocks b ON b.node_id = n.id
          WHERE n.document_id = $1 AND n.id = $2 AND b.block_key = 'summary'`,
        [documentId, overviewNodeId],
      );
      const overviewContentId = overview.rows[0]!.content_document_id;
      const overviewBlockId = overview.rows[0]!.block_id;
      await setReviewSummary(
        {contentDocumentId: overviewContentId, summaryBlockId: overviewBlockId},
        'Ready for review',
      );
      let loaded = await loadReviewTree(pool, documentId);
      const overviewDigest = (
        await loadSectionRequirement(loaded, overviewNodeId)
      ).digest;
      await submitSection({
        documentId,
        nodeId: overviewNodeId,
        expectedDigest: overviewDigest,
        actor: reviewAuthor,
        claims: {role: 'editor', scope: 'tree-wide', binding: {}},
      });
      await acceptSection({
        documentId,
        nodeId: overviewNodeId,
        expectedDigest: overviewDigest,
        actor: reviewReviewer,
        claims: reviewerClaims,
      });

      const added = await addTreeNode({
        ...input(documentId, 1, bus),
        parentId: created.rootId,
        sectionTypeKey: 'note',
        placementKey: null,
        position: 1,
      });
      const noteNodeId = added.node.id;
      loaded = await loadReviewTree(pool, documentId);
      const noteDigest = (await loadSectionRequirement(loaded, noteNodeId)).digest;
      await submitSection({
        documentId,
        nodeId: noteNodeId,
        expectedDigest: noteDigest,
        actor: reviewAuthor,
        claims: {role: 'editor', scope: 'tree-wide', binding: {}},
      });
      await acceptSection({
        documentId,
        nodeId: noteNodeId,
        expectedDigest: noteDigest,
        actor: reviewReviewer,
        claims: reviewerClaims,
      });

      await pool.query(
        `UPDATE document_nodes SET position = position + 10
          WHERE document_id = $1 AND id = $2`,
        [documentId, overviewNodeId],
      );
      await restoreTreeVersion({
        documentId,
        version: 1,
        baseVersion: 2,
        actor: reviewAuthor,
        claims: ownerClaims,
        bus,
      });

      const changed = await pool.query<{
        transition: string;
        node_ids: string[];
      }>(
        `SELECT transition, node_ids FROM tree_review_events
          WHERE tree_document_id = $1 AND transition = 'changed'`,
        [documentId],
      );
      const changedIds = new Set(changed.rows.flatMap((row) => row.node_ids));
      expect(changedIds.has(overviewNodeId)).toBe(true);
      expect(changedIds.has(noteNodeId)).toBe(true);

      const restored = await loadReviewTree(pool, documentId);
      expect(
        (await loadSectionRequirement(restored, overviewNodeId)).state,
      ).toBe('changed');
      expect(restored.rows.some((row) => row.id === noteNodeId)).toBe(false);
    } finally {
      await bus.stop();
    }
  });

  it('rekeys a missing live block row while preserving surviving ids', async () => {
    const templateId = `test/restore-rekey-${randomUUID()}`;
    templateIds.add(templateId);
    const template = await publishTemplate({
      manifest: reviewManifest(templateId),
      scope: 'deployment',
    });
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const documentId = randomUUID();
    treeIds.push(documentId);
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-restore-rekey/${documentId}`,
        title: 'Restore rekey tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template,
        bus,
      });
      const overviewNodeId = created.placementMap.overview!;
      const overview = await pool.query<{
        content_document_id: string;
        block_id: string;
      }>(
        `SELECT n.content_document_id, b.block_id
           FROM document_nodes n JOIN tree_section_blocks b ON b.node_id = n.id
          WHERE n.document_id = $1 AND n.id = $2 AND b.block_key = 'summary'`,
        [documentId, overviewNodeId],
      );
      const overviewContentId = overview.rows[0]!.content_document_id;
      const originalOverviewBlockId = overview.rows[0]!.block_id;
      await setReviewSummary(
        {
          contentDocumentId: overviewContentId,
          summaryBlockId: originalOverviewBlockId,
        },
        'Recovered content',
      );
      const details = await addTreeNode({
        ...input(documentId, 1, bus),
        parentId: created.rootId,
        sectionTypeKey: 'details',
        placementKey: null,
        position: 1,
      });
      const detailsBlock = await pool.query<{block_id: string}>(
        `SELECT block_id FROM tree_section_blocks
          WHERE tree_document_id = $1 AND node_id = $2 AND block_key = 'items'`,
        [documentId, details.node.id],
      );
      const survivingDetailsBlockId = detailsBlock.rows[0]!.block_id;
      await addTreeNode({
        ...input(documentId, 2, bus),
        parentId: created.rootId,
        sectionTypeKey: 'note',
        placementKey: null,
        position: 2,
      });

      await pool.query(
        `DELETE FROM tree_section_blocks
          WHERE tree_document_id = $1 AND node_id = $2 AND block_key = 'summary'`,
        [documentId, overviewNodeId],
      );
      await restoreTreeVersion({
        documentId,
        version: 2,
        baseVersion: 3,
        actor: reviewAuthor,
        claims: ownerClaims,
        bus,
      });

      const restoredOverview = await pool.query<{block_id: string}>(
        `SELECT block_id FROM tree_section_blocks
          WHERE tree_document_id = $1 AND node_id = $2 AND block_key = 'summary'`,
        [documentId, overviewNodeId],
      );
      const restoredDetails = await pool.query<{block_id: string}>(
        `SELECT block_id FROM tree_section_blocks
          WHERE tree_document_id = $1 AND node_id = $2 AND block_key = 'items'`,
        [documentId, details.node.id],
      );
      expect(restoredOverview.rows[0]?.block_id).not.toBe(
        originalOverviewBlockId,
      );
      expect(restoredDetails.rows[0]?.block_id).toBe(survivingDetailsBlockId);

      const restoredTree = await loadReviewTree(pool, documentId);
      const requirement = await loadSectionRequirement(
        restoredTree,
        overviewNodeId,
      );
      const summary = requirement.blocks.find(
        (block) => block.blockKey === 'summary',
      );
      expect(summary?.present).toBe(true);
      expect(summary?.locked).toBe(false);
      expect(summary?.digest).not.toBe('');
      expect(requirement.requiredMet).toBe(true);
    } finally {
      await bus.stop();
    }
  });
});
