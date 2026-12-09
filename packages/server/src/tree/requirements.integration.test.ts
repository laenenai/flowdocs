import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {
  authorClaims,
  createReviewHarness,
  reviewAuthor,
  reviewManifest,
  reviewerClaims,
  reviewReviewer,
} from './review.test-helpers.js';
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
});
