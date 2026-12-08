// Real-Postgres coverage for the document-tree control plane.
//
// The unit suite pins the visibility projection; this file proves the schema,
// the ACL storage, and the filtered snapshot against real JSONB rows.
//
// Gating: the suite only runs with TEST_DATABASE_URL set — CI's scripts/ci.mjs
// starts a disposable container and applies the migrations first.

// Must stay the first import: it configures the environment before env.ts and
// the shared pool load.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import {DEFAULT_TREE_MANIFEST} from '../templates/default-tree.js';
import type {TreeClaims as ExactTreeClaims} from './claims.js';
import {
  createTree,
  insertNode,
  isTreeContentDocument,
  loadFilteredTree,
  loadTreeRows,
  loadTreeVersion,
} from './tree-db.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import type {NodeAcl, TreeSnapshot, TreeWideTreeSnapshot} from './types.js';

const READ_EDIT: NodeAcl = {viewer: ['read'], editor: ['read', 'edit']};
const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;

async function insertDocument(id: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, $3)`,
    [id, `tree-test/${id}`, title],
  );
}

function expectTreeWide(snapshot: TreeSnapshot | null): TreeWideTreeSnapshot {
  if (snapshot === null || snapshot.scope === 'section') {
    throw new Error('Expected a version-bearing tree-wide snapshot');
  }
  return snapshot;
}

describe.skipIf(!TEST_DATABASE_URL)('document tree rows', () => {
  beforeAll(async () => {
    const tables = await pool.query<{table_name: string}>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = current_schema()
          AND table_name IN ('document_trees', 'document_nodes',
                             'document_tree_events')
        ORDER BY table_name`,
    );
    expect(
      tables.rows.map((row) => row.table_name),
      'TEST_DATABASE_URL is set but migration 0013 is not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
    ).toEqual(['document_nodes', 'document_tree_events', 'document_trees']);
  });

  afterAll(async () => {
    // The pool is process-local (vitest isolates test files).
    await pool.end();
  });

  it('filters hidden subtrees and reindexes visible siblings', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentFinance = randomUUID();
    const contentLegal = randomUUID();
    const contentLegalChild = randomUUID();
    const contentAppendix = randomUUID();
    const rootId = randomUUID();
    const financeId = randomUUID();
    const legalId = randomUUID();
    const legalChildId = randomUUID();
    const appendixId = randomUUID();
    const documentIds = [
      documentId,
      contentRoot,
      contentFinance,
      contentLegal,
      contentLegalChild,
      contentAppendix,
    ];

    try {
      await insertDocument(documentId, 'Agreement');
      await insertDocument(contentRoot, 'Agreement content');
      await insertDocument(contentFinance, 'Finance content');
      await insertDocument(contentLegal, 'Legal content');
      await insertDocument(contentLegalChild, 'Legal child content');
      await insertDocument(contentAppendix, 'Appendix content');

      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Agreement',
          contentDocumentId: contentRoot,
          acl: READ_EDIT,
        },
      });
      await insertNode({
        id: financeId,
        documentId,
        parentId: rootId,
        position: 0,
        label: 'Finance',
        contentDocumentId: contentFinance,
        acl: {viewer: [], editor: ['read', 'edit']},
      });
      await insertNode({
        id: legalId,
        documentId,
        parentId: rootId,
        position: 1,
        label: 'Legal',
        contentDocumentId: contentLegal,
        acl: {viewer: [], editor: []},
      });
      await insertNode({
        id: legalChildId,
        documentId,
        parentId: legalId,
        position: 0,
        label: 'Legal child',
        contentDocumentId: contentLegalChild,
        acl: {viewer: ['read'], editor: ['read']},
      });
      await insertNode({
        id: appendixId,
        documentId,
        parentId: rootId,
        position: 2,
        label: 'Appendix',
        contentDocumentId: contentAppendix,
        acl: {viewer: ['read'], editor: ['read']},
      });

      expect(await loadTreeVersion(documentId)).toBe(1);
      expect(await loadTreeRows(documentId)).toHaveLength(5);
      expect(await isTreeContentDocument(contentLegal)).toBe(true);
      expect(await isTreeContentDocument(documentId)).toBe(false);

      const viewer = expectTreeWide(await loadFilteredTree({
        documentId,
        claims: {role: 'viewer'},
      }));
      expect(viewer?.rootId).toBe(rootId);
      expect(viewer?.nodes.map((node) => node.id)).toEqual([
        rootId,
        appendixId,
      ]);
      expect(viewer?.nodes.map((node) => node.position)).toEqual([0, 0]);
      expect(JSON.stringify(viewer)).not.toContain(legalId);
      expect(JSON.stringify(viewer)).not.toContain(legalChildId);
      expect(JSON.stringify(viewer)).not.toContain('Legal');

      const editor = expectTreeWide(await loadFilteredTree({
        documentId,
        claims: {role: 'editor'},
      }));
      expect(editor?.nodes.map((node) => node.id)).toEqual([
        rootId,
        financeId,
        appendixId,
      ]);
      expect(editor?.nodes.map((node) => node.position)).toEqual([0, 0, 1]);
      expect(JSON.stringify(editor)).not.toContain(legalChildId);

      const owner = expectTreeWide(await loadFilteredTree({
        documentId,
        claims: {role: 'owner'},
      }));
      expect(owner?.nodes.map((node) => node.id)).toEqual([
        rootId,
        financeId,
        legalId,
        legalChildId,
        appendixId,
      ]);
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });

  it('derives exact ACLs from the current pin and projects only a scoped attachment', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentChild = randomUUID();
    const rootId = randomUUID();
    const childId = randomUUID();
    const documentIds = [documentId, contentRoot, contentChild];
    const templateId = `test/exact-visibility-${documentId}`;
    const manifest = structuredClone(DEFAULT_TREE_MANIFEST);
    manifest.id = templateId;
    manifest.tree.root.acl = {
      owner: [...OWNER],
      viewer: ['read', 'comment', 'edit'],
    };
    manifest.tree.root.children = [{
      key: 'bound',
      type: 'document',
      label: 'Bound section',
      authoring: {presence: 'required', removal: 'forbid', renamable: false},
      acl: {owner: [...OWNER], viewer: ['read', 'edit']},
      children: [],
    }];

    try {
      const pin = await publishTemplate({manifest, scope: 'deployment'});
      await insertDocument(documentId, 'Exact pinned tree');
      await insertDocument(contentRoot, 'Root content');
      await insertDocument(contentChild, 'Child content');
      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Root',
          contentDocumentId: contentRoot,
          acl: {editor: ['read', 'comment']},
        },
      });
      await insertNode({
        id: childId,
        documentId,
        parentId: rootId,
        position: 0,
        label: 'Bound section',
        contentDocumentId: contentChild,
        acl: {viewer: ['read', 'comment']},
      });
      await pool.query(
        `UPDATE document_trees
            SET template_id = $2, template_version = $3,
                template_manifest_hash = $4, migration_state = 'complete'
          WHERE document_id = $1`,
        [documentId, pin.templateId, pin.version, pin.manifestHash],
      );
      await pool.query(
        `UPDATE document_nodes
            SET content = '{"kind":"document","template":null}'::jsonb,
                placement_key = $3, section_type_key = 'document'
          WHERE document_id = $1 AND id = $2`,
        [documentId, rootId, 'root'],
      );
      await pool.query(
        `UPDATE document_nodes
            SET content = '{"kind":"document","template":null}'::jsonb,
                placement_key = 'bound', section_type_key = 'document'
          WHERE document_id = $1 AND id = $2`,
        [documentId, childId],
      );

      const treeWide = expectTreeWide(await loadFilteredTree({
        documentId,
        claims: {role: 'viewer', scope: 'tree-wide', binding: {}} satisfies ExactTreeClaims,
      }));
      expect(treeWide?.nodes.map((node) => node.id)).toEqual([rootId, childId]);
      expect(treeWide?.nodes[1]).toMatchObject({
        placementKey: 'bound',
        sectionTypeKey: 'document',
        content: {kind: 'document', template: null},
        capabilities: {
          read: true,
          comment: false,
          edit: true,
          review: false,
          manage_tree: false,
        },
      });
      expect(JSON.stringify(treeWide)).not.toContain('"acl"');
      expect(JSON.stringify(treeWide)).not.toContain('"authoring"');
      expect(treeWide.nodes.every((node) => !('actions' in node))).toBe(true);

      const owner = expectTreeWide(await loadFilteredTree({
        documentId,
        claims: {role: 'owner', scope: 'tree-wide', binding: {}} satisfies ExactTreeClaims,
      }));
      expect(owner.nodes.map((node) => node.id)).toEqual([rootId, childId]);
      expect(owner.nodes[0]?.authoring).toMatchObject({
        presence: 'required',
        removal: 'forbid',
        renamable: true,
        addChildren: {mode: 'any', sectionTypeKeys: ['document']},
        addOptions: [{sectionTypeKey: 'document', placementKey: null}],
        actions: {
          addChild: true,
          rename: true,
          reorder: false,
          reparent: false,
          remove: false,
          removeReason: 'root',
        },
      });
      expect(owner.nodes[0]?.authoring?.addOptions).not.toEqual(
        expect.arrayContaining([expect.objectContaining({placementKey: 'bound'})]),
      );
      expect(owner.nodes[1]?.authoring).toMatchObject({
        presence: 'required',
        removal: 'forbid',
        renamable: false,
        actions: {
          rename: false,
          remove: false,
          removeReason: 'required',
        },
      });

      const scoped = await loadFilteredTree({
        documentId,
        claims: {
          role: 'viewer',
          scope: 'section',
          binding: {nodeId: childId, documentId: contentChild},
        } satisfies ExactTreeClaims,
      });
      expect(scoped).toEqual({
        scope: 'section',
        documentId,
        rootId: null,
        nodes: [{
          id: childId,
          kind: 'section',
          label: 'Bound section',
          contentDocumentId: contentChild,
          content: {kind: 'document', template: null},
          placementKey: 'bound',
          sectionTypeKey: 'document',
          capabilities: {
            read: true,
            comment: false,
            edit: true,
            review: false,
            manage_tree: false,
          },
        }],
      });
      expect(scoped).not.toHaveProperty('treeVersion');
      expect(JSON.stringify(scoped)).not.toContain('"authoring"');
      expect(JSON.stringify(scoped)).not.toContain('"actions"');
      expect(JSON.stringify(scoped)).not.toContain('"addOptions"');

      const scopedGrant: NonNullable<AccessClaims['treeGrants']>[number] = {
        treeId: documentId,
        bucket: 'default',
        prefix: '',
        role: 'viewer',
        nodeId: childId,
        documentId: contentChild,
      };
      const rootGrant: NonNullable<AccessClaims['treeGrants']>[number] = {
        ...scopedGrant,
        nodeId: rootId,
        documentId: contentRoot,
      };
      const verified = (
        treeGrants?: AccessClaims['treeGrants'],
        documentNarrowing?: string,
      ): AccessClaims => ({
        actor: {id: 'content-owner', name: 'Content Owner'},
        bucket: 'default',
        prefix: '',
        role: 'owner',
        ...(treeGrants === undefined ? {} : {treeGrants}),
        ...(documentNarrowing === undefined ? {} : {documentId: documentNarrowing}),
      });
      const throughProductionGrant = async (accessClaims: AccessClaims) =>
        loadFilteredTree({
          documentId,
          claims: {role: 'owner'},
          accessClaims,
        });
      const ownerGrant: NonNullable<AccessClaims['treeGrants']>[number] = {
        treeId: documentId,
        bucket: 'default',
        prefix: '',
        role: 'owner',
      };

      expect(await throughProductionGrant(verified([ownerGrant]))).toEqual(owner);
      expect(await throughProductionGrant(verified([scopedGrant]))).toEqual(scoped);
      expect(
        await throughProductionGrant(verified([scopedGrant], contentChild)),
        'top-level document narrowing matches the current scoped attachment',
      ).toEqual(scoped);
      expect(
        await throughProductionGrant(verified([scopedGrant, rootGrant])),
        'multiple matching N-section grants never guess a target',
      ).toBeNull();

      const denied: Array<[string, AccessClaims]> = [
        ['missing tree grants', verified()],
        ['a foreign tree grant', verified([{...scopedGrant, treeId: randomUUID()}])],
        ['a foreign node binding', verified([{...scopedGrant, nodeId: randomUUID()}])],
        [
          'a node/document binding that is not the current attachment',
          verified([{...scopedGrant, documentId: contentRoot}]),
        ],
        [
          'top-level document narrowing that differs from the current attachment',
          verified([scopedGrant], contentRoot),
        ],
      ];
      for (const [label, accessClaims] of denied) {
        expect(
          await throughProductionGrant(accessClaims),
          `${label} must not fall back to base/document ownership`,
        ).toBeNull();
      }
    } finally {
      await deleteTreeFixtures(documentIds);
      await pool.query('DELETE FROM templates WHERE template_id = $1', [templateId]);
    }
  });
});
