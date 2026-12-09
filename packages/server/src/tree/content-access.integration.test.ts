import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {AccessClaims} from '../auth-types.js';
import {
  createDocumentRecord,
  deleteDocumentRecord,
  getDocumentLocation,
} from '../db.js';
import {pool} from '../db-pool.js';
import {createInitialState} from '../seed.js';
import {parseTreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {publishTemplate} from '../templates/db.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {
  authorizeCurrentTreeContent,
  classifyTreeContentDocument,
} from './content-access.js';
import {instantiateTree} from './instantiate.js';

const run = randomUUID();
const owner = {id: 'content-owner', name: 'Content Owner'};
const treeIds: string[] = [];
let template: TemplateRecord;

function manifest() {
  return parseTreeTemplateManifest({
    schema: 1,
    kind: 'tree',
    id: `test/content-access-${run}`,
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Content access',
    acl: {
      owner: {
        label: 'Owner',
        capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
      },
      viewer: {label: 'Viewer', capabilities: ['read']},
      editor: {label: 'Editor', capabilities: ['read', 'comment', 'edit']},
      reviewer: {label: 'Reviewer', capabilities: ['read', 'comment', 'review']},
    },
    authoring: {
      presence: 'optional',
      removal: 'subtree',
      addChildren: 'none',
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
    },
    tree: {
      root: {
        key: 'root',
        type: 'section',
        label: 'Root',
        authoring: {
          presence: 'required',
          removal: 'forbid',
          addChildren: 'none',
          minChildren: 0,
          maxChildren: null,
          renamable: true,
          movable: {reorder: false, reparent: false},
        },
        children: [],
      },
    },
  });
}

function claims(role: AccessClaims['role'], treeId: string): AccessClaims {
  return {
    actor: {id: `${role}-actor`, name: role},
    bucket: 'default',
    prefix: '',
    role,
    treeGrants: [{treeId, bucket: 'default', prefix: '', role}],
  };
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  template = await publishTemplate({manifest: manifest(), scope: 'deployment'});
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const content = await pool.query<{content_document_id: string}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = ANY($1::text[]) AND content_document_id IS NOT NULL`,
    [treeIds],
  );
  await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
    [...treeIds, ...content.rows.map((row) => row.content_document_id)],
  ]);
  await pool.query('DELETE FROM templates WHERE template_id = $1', [template.templateId]);
  await pool.end();
});

async function treeContent(): Promise<{treeId: string; nodeId: string; contentId: string}> {
  const treeId = randomUUID();
  treeIds.push(treeId);
  const created = await instantiateTree({
    id: treeId,
    bucket: 'default',
    key: `tree-content/${treeId}`,
    title: 'Content tree',
    owner,
    actor: owner,
    template,
    bus: new MemoryTreeEventBus(),
  });
  const node = await pool.query<{id: string; content_document_id: string}>(
    `SELECT id, content_document_id FROM document_nodes
      WHERE document_id = $1 AND parent_id IS NULL`,
    [treeId],
  );
  return {
    treeId,
    nodeId: node.rows[0]!.id,
    contentId: node.rows[0]!.content_document_id,
  };
}

describe.skipIf(!TEST_DATABASE_URL)('tree content access', () => {
  it('classifies and authorizes an attached content document by exact ACL', async () => {
    const {treeId, nodeId, contentId} = await treeContent();
    const location = await getDocumentLocation(contentId);
    expect(location).not.toBeNull();
    expect(await classifyTreeContentDocument(contentId, location!)).toMatchObject({
      treeId,
      nodeId,
      retained: false,
      pin: {id: template.templateId, version: template.version},
    });

    const viewer = await authorizeCurrentTreeContent({
      claims: claims('viewer', treeId),
      documentId: contentId,
      location: location!,
      capability: 'read',
    });
    expect(viewer?.capabilities).toEqual(new Set(['read']));
    await expect(authorizeCurrentTreeContent({
      claims: claims('viewer', treeId),
      documentId: contentId,
      location: location!,
      capability: 'write',
    })).rejects.toMatchObject({code: 'TreeForbidden'});

    const editor = await authorizeCurrentTreeContent({
      claims: claims('editor', treeId),
      documentId: contentId,
      location: location!,
      capability: 'write',
    });
    expect(editor?.capabilities).toEqual(new Set(['read', 'comment', 'edit']));
  });

  it('denies a mismatched binding and returns null for an ordinary document', async () => {
    const {treeId, contentId} = await treeContent();
    const location = await getDocumentLocation(contentId);
    await expect(authorizeCurrentTreeContent({
      claims: claims('owner', treeId),
      documentId: contentId,
      location: location!,
      capability: 'write',
      binding: {nodeId: 'another-node'},
    })).rejects.toMatchObject({code: 'TreeForbidden'});

    const ordinaryId = randomUUID();
    await createDocumentRecord(
      ordinaryId,
      'default',
      `ordinary/${run}/${ordinaryId}`,
      'Ordinary',
      createInitialState(),
    );
    try {
      const ordinary = await getDocumentLocation(ordinaryId);
      expect(await authorizeCurrentTreeContent({
        claims: claims('owner', treeId),
        documentId: ordinaryId,
        location: ordinary!,
        capability: 'write',
      })).toBeNull();
    } finally {
      await deleteDocumentRecord(ordinaryId);
    }
  });
});
