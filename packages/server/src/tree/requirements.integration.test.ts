import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db.js';
import {
  authorClaims,
  createReviewHarness,
  reviewAuthor,
  reviewManifest,
  reviewerClaims,
  reviewReviewer,
} from './review.test-helpers.js';
import type {ReviewFixture} from './review.test-helpers.js';
import {getTreeRequirements} from './requirements.js';
import {acceptSection} from './section-review.js';

const harness = createReviewHarness('requirements');

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.setup((id) => {
    const manifest = reviewManifest(id);
    manifest.tree.root.children.push({
      key: 'details',
      type: 'details',
      label: 'Details',
      authoring: {presence: 'optional', initial: 'included'},
      children: [],
    });
    return manifest;
  });
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.cleanup();
});

describe.skipIf(!TEST_DATABASE_URL)('tree requirements projection', () => {
  async function resourceFor(tree: ReviewFixture) {
    const row = await pool.query<{key: string}>(
      `SELECT key FROM documents WHERE id = $1`,
      [tree.documentId],
    );
    return {bucket: 'default', key: row.rows[0]!.key};
  }

  function treeWideAccess(tree: ReviewFixture): AccessClaims {
    return {
      actor: {id: 'requirements-owner', name: 'Requirements Owner'},
      bucket: 'default',
      prefix: '',
      role: 'owner',
      treeGrants: [
        {treeId: tree.documentId, bucket: 'default', prefix: '', role: 'owner'},
      ],
    };
  }

  function sectionAccess(tree: ReviewFixture): AccessClaims {
    return {
      actor: {id: 'requirements-section', name: 'Section Reader'},
      bucket: 'default',
      prefix: '',
      role: 'reviewer',
      treeGrants: [
        {
          treeId: tree.documentId,
          bucket: 'default',
          prefix: '',
          role: 'reviewer',
          nodeId: tree.overviewNodeId,
          documentId: tree.contentDocumentId,
        },
      ],
    };
  }

  it('projects every section with blocks, checks, state, digest, and actions', async () => {
    const tree = await harness.newTree();
    const requirements = await getTreeRequirements({
      documentId: tree.documentId,
      actor: reviewReviewer,
      claims: reviewerClaims,
    });

    expect(requirements.state).toBe('draft');
    expect(requirements.sections.map((section) => section.review)).toEqual([
      'required',
      'optional',
    ]);
    expect(requirements.sections[0]?.blocks[0]?.blockKey).toBe('summary');
    expect(requirements.sections[0]?.checks[0]?.severity).toBe('blocking');
    expect(requirements.sections[0]?.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(requirements.allowedActions).not.toContain('submit');
    expect(requirements.template?.id).toContain('requirements-');
    expect(requirements.latestEvent).toBeNull();
  });

  it('withholds accept from the section author', async () => {
    const tree = await harness.newTree();
    const requirements = await getTreeRequirements({
      documentId: tree.documentId,
      actor: reviewAuthor,
      claims: authorClaims,
    });
    expect(requirements.sections[0]?.allowedActions).not.toContain('accept');
    expect(requirements.sections[0]?.allowedActions).not.toContain('reopen');
    expect(requirements.allowedActions).not.toContain('accept');
  });

  it('reports submitted and accepted requirements with tree actions', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    await harness.submit(tree);
    const submitted = await getTreeRequirements({
      documentId: tree.documentId,
      actor: reviewReviewer,
      claims: reviewerClaims,
    });
    expect(submitted.state).toBe('in_review');
    expect(submitted.summary.submissionMet).toBe(true);
    expect(submitted.sections[0]?.allowedActions).toContain('accept');

    await acceptSection({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      expectedDigest: await harness.digest(tree),
      actor: reviewReviewer,
      claims: reviewerClaims,
    });
    const accepted = await getTreeRequirements({
      documentId: tree.documentId,
      actor: reviewReviewer,
      claims: reviewerClaims,
    });
    expect(accepted.state).toBe('accepted');
    expect(accepted.summary.requiredAccepted).toBe(1);
    expect(accepted.summary.acceptanceMet).toBe(true);
    expect(accepted.sections[0]?.state).toBe('accepted');
  });

  it('filters the projection to a section-bound grant', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    await harness.submit(tree);
    const resource = await resourceFor(tree);
    const detailsNodeId = tree.placementMap.details!;
    const detailsBlock = await pool.query<{block_id: string}>(
      `SELECT block_id FROM tree_section_blocks
        WHERE tree_document_id = $1 AND node_id = $2 AND block_key = 'items'`,
      [tree.documentId, detailsNodeId],
    );

    const requirements = await getTreeRequirements({
      documentId: tree.documentId,
      actor: {id: 'requirements-section', name: 'Section Reader'},
      access: sectionAccess(tree),
      resource,
    });

    expect(requirements.sections.map((section) => section.nodeId)).toEqual([
      tree.overviewNodeId,
    ]);
    expect(requirements.latestEvent?.nodeIds).toEqual([tree.overviewNodeId]);
    expect(requirements.summary.requiredTotal).toBe(1);
    const serialized = JSON.stringify(requirements);
    expect(serialized).not.toContain(detailsNodeId);
    expect(serialized).not.toContain(detailsBlock.rows[0]!.block_id);
    expect(serialized).not.toContain('items');
  });

  it('keeps a document-bound tree-wide token scoped to its own document', async () => {
    const tree = await harness.newTree();
    const resource = await resourceFor(tree);
    const scoped = treeWideAccess(tree);
    scoped.documentId = tree.documentId;
    const requirements = await getTreeRequirements({
      documentId: tree.documentId,
      actor: scoped.actor,
      access: scoped,
      resource,
    });
    expect(requirements.sections.map((section) => section.review)).toEqual([
      'required',
      'optional',
    ]);

    const other = treeWideAccess(tree);
    other.documentId = tree.contentDocumentId;
    const contentScoped = await getTreeRequirements({
      documentId: tree.documentId,
      actor: other.actor,
      access: other,
      resource,
    });
    expect(
      contentScoped.sections.map((section) => section.nodeId),
    ).toEqual([tree.overviewNodeId]);
    expect(JSON.stringify(contentScoped)).not.toContain(
      tree.placementMap.details!,
    );
  });

  it('rejects bucket-, prefix-, and no-grant callers without read scope', async () => {
    const tree = await harness.newTree();
    const resource = await resourceFor(tree);
    const base = {
      actor: {id: 'requirements-outsider', name: 'Outsider'},
      role: 'owner' as const,
    };
    for (const claims of [
      {...base, bucket: 'default', prefix: ''},
      {...base, bucket: 'default', prefix: 'another-prefix/'},
      {...base, bucket: 'other-bucket', prefix: ''},
      {
        ...base,
        bucket: 'default',
        prefix: '',
        treeGrants: [
          {
            treeId: '00000000-0000-4000-8000-000000000000',
            bucket: 'default',
            prefix: '',
            role: 'owner' as const,
          },
        ],
      },
    ]) {
      await expect(
        getTreeRequirements({
          documentId: tree.documentId,
          actor: base.actor,
          access: claims,
          resource,
        }),
      ).rejects.toMatchObject({status: 403});
    }
  });
});
