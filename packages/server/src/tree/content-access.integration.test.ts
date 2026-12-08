import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {requireDocumentAccess, type AccessClaims, type DocumentRole} from '../auth.js';
import {pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import {parseTreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import type {TreeGrant} from '../auth-types.js';
import {
  authorizeCurrentTreeContent,
  requireTreeContentAccess,
} from './content-access.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {loadTreeRows} from './tree-db.js';

const run = randomUUID();
const owner = {id: 'content-owner', name: 'Content Owner'};
const treeIds: string[] = [];
let template: TemplateRecord;

function manifest() {
  return parseTreeTemplateManifest({
    schema: 3,
    kind: 'tree',
    id: `test/content-access-${run}`,
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Content access',
    acl: {
      owner: {label: 'Owner', capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree']},
      viewer: {label: 'Viewer', capabilities: ['read']},
      editor: {label: 'Editor', capabilities: ['read', 'comment', 'edit']},
      reviewer: {label: 'Reviewer', capabilities: ['read', 'comment', 'review']},
    },
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'none',
      minChildren: 0, maxChildren: null, renamable: true,
      movable: {reorder: true, reparent: true},
    },
    sectionTypes: {document: {label: 'Document', content: {kind: 'document'}}},
    tree: {root: {
      key: 'root', type: 'document', label: 'Root',
      authoring: {
        presence: 'required', removal: 'forbid', addChildren: 'none',
        minChildren: 0, maxChildren: null, renamable: true,
        movable: {reorder: false, reparent: false},
      },
      children: [{
        key: 'child', type: 'document', label: 'Child',
        authoring: {presence: 'required'}, children: [],
      }],
    }},
  });
}

async function fixture() {
  const treeId = randomUUID();
  treeIds.push(treeId);
  await instantiateTree({
    id: treeId, bucket: 'default', key: `content-access/${run}/${treeId}`,
    title: 'Protected tree', owner, actor: owner, template,
    bus: new MemoryTreeEventBus(),
  });
  const rows = await loadTreeRows(treeId);
  const documents = rows.map((row) => ({
    nodeId: row.id,
    documentId: row.contentDocumentId!,
  }));
  const location = await pool.query<{id: string; bucket: string; key: string}>(
    'SELECT id, bucket, key FROM documents WHERE id = $1',
    [documents[0]!.documentId],
  );
  return {treeId, rows, documents, location: location.rows[0]!};
}

function grant(treeId: string, role: DocumentRole, binding: Partial<TreeGrant> = {}): TreeGrant {
  return {treeId, bucket: 'default', prefix: '', role, ...binding};
}

function claims(
  documentId: string,
  role: DocumentRole,
  treeGrants?: TreeGrant[],
): AccessClaims {
  return {
    actor: {id: 'caller', name: 'Caller'}, bucket: 'default', prefix: '',
    documentId, role, expiresAt: Date.now() + 60_000,
    ...(treeGrants === undefined ? {} : {treeGrants}),
  };
}

async function rejected(promise: Promise<unknown>, code = 'TreeForbidden') {
  await expect(promise).rejects.toMatchObject({status: 403, code});
}

beforeAll(async () => {
  if (TEST_DATABASE_URL) template = await publishTemplate({manifest: manifest(), scope: 'deployment'});
});

afterAll(async () => {
  if (TEST_DATABASE_URL) {
    await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query(
      `DELETE FROM documents WHERE id = ANY($1::text[])
         OR (bucket = 'default' AND key LIKE ANY($2::text[]))`,
      [treeIds, treeIds.map((id) => `.flowdoc-tree/${id}/%`)],
    ).catch(() => undefined);
    await pool.query('DELETE FROM templates WHERE template_id = $1', [`test/content-access-${run}`]);
  }
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('central tree content authorization', () => {
  it('intersects document ownership with tree ACL instead of inferring tree ownership', async () => {
    const current = await fixture();
    const target = current.documents[0]!;
    const access = claims(target.documentId, 'owner', [grant(current.treeId, 'viewer')]);

    const read = await authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'read',
    });
    expect(read).toMatchObject({
      treeId: current.treeId,
      treeClaims: {role: 'viewer', scope: 'tree-wide'},
    });
    expect(read?.capabilities.has('read')).toBe(true);
    await rejected(authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'write',
    }));
    await rejected(authorizeCurrentTreeContent({
      claims: claims(target.documentId, 'owner'), documentId: target.documentId,
      location: current.location, capability: 'read',
    }));
  });

  it('selects exactly the current section binding and never a sibling', async () => {
    const current = await fixture();
    const [target, sibling] = current.documents;
    const scoped = grant(current.treeId, 'editor', {
      nodeId: target!.nodeId, documentId: target!.documentId,
    });
    const firstLocation = await pool.query<{id: string; bucket: string; key: string}>(
      'SELECT id, bucket, key FROM documents WHERE id = $1', [target!.documentId],
    );
    const result = await authorizeCurrentTreeContent({
      claims: claims(target!.documentId, 'editor', [scoped]),
      documentId: target!.documentId, location: firstLocation.rows[0]!, capability: 'write',
    });
    expect(result?.treeClaims).toMatchObject({
      scope: 'section', binding: {nodeId: target!.nodeId, documentId: target!.documentId},
    });
    expect(result?.capabilities.has('edit')).toBe(true);

    const siblingLocation = await pool.query<{id: string; bucket: string; key: string}>(
      'SELECT id, bucket, key FROM documents WHERE id = $1', [sibling!.documentId],
    );
    await rejected(authorizeCurrentTreeContent({
      claims: claims(sibling!.documentId, 'owner', [scoped]),
      documentId: sibling!.documentId, location: siblingLocation.rows[0]!, capability: 'read',
    }));
  });

  it('denies detached retained content and incomplete migration state', async () => {
    const current = await fixture();
    const target = current.documents[0]!;
    const access = claims(target.documentId, 'owner', [grant(current.treeId, 'owner')]);
    await pool.query(
      `UPDATE document_nodes SET content_document_id = NULL,
         content = '{"kind":"host","hostType":"tasks","hostConfig":{}}'::jsonb
       WHERE document_id = $1 AND id = $2`,
      [current.treeId, target.nodeId],
    );
    await rejected(authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'read',
    }));

    const second = await fixture();
    const secondTarget = second.documents[0]!;
    await pool.query(
      "UPDATE document_trees SET migration_state = 'running' WHERE document_id = $1",
      [second.treeId],
    );
    await rejected(authorizeCurrentTreeContent({
      claims: claims(secondTarget.documentId, 'owner', [grant(second.treeId, 'owner')]),
      documentId: secondTarget.documentId,
      location: (await pool.query<{id: string; bucket: string; key: string}>(
        'SELECT id, bucket, key FROM documents WHERE id = $1', [secondTarget.documentId],
      )).rows[0]!,
      capability: 'read',
    }));
  });

  it('fails closed across a detach race and a tombstoned direct id', async () => {
    const current = await fixture();
    const target = current.documents[0]!;
    const access = claims(target.documentId, 'owner', [grant(current.treeId, 'owner')]);
    const attempted = authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'write',
    });
    const detached = pool.query(
      `UPDATE document_nodes SET content_document_id = NULL,
         content = '{"kind":"host","hostType":"tasks","hostConfig":{}}'::jsonb
       WHERE document_id = $1 AND id = $2`,
      [current.treeId, target.nodeId],
    );
    await Promise.allSettled([attempted, detached]);
    await detached;
    await rejected(authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'read',
    }));

    const {signDevToken} = await import('../auth-dev.js');
    const token = await signDevToken({bucket: 'default', role: 'owner'});
    await expect(requireTreeContentAccess(
      {headers: {authorization: `Bearer ${token}`}} as never,
      randomUUID(), 'read',
    )).rejects.toMatchObject({status: 404, code: 'NoSuchKey'});
  });

  it('forces Hocuspocus read-only when document write meets a tree edit denial', async () => {
    const {authorizeCollaborationConnection} = await import('../collab.js');
    const {signDevToken} = await import('../auth-dev.js');
    const current = await fixture();
    const target = current.documents[0]!;
    const viewer = await signDevToken({
      bucket: 'default', documentId: target.documentId, role: 'owner',
      treeGrants: [grant(current.treeId, 'viewer')],
    });
    const config = {readOnly: false};
    await expect(authorizeCollaborationConnection(
      target.documentId, viewer, config,
    )).resolves.toMatchObject({role: 'owner'});
    expect(config.readOnly).toBe(true);

    const denied = await signDevToken({
      bucket: 'default', documentId: target.documentId, role: 'owner',
    });
    await expect(authorizeCollaborationConnection(
      target.documentId, denied, {readOnly: false},
    )).rejects.toThrow();
  });

  it('delegates requireDocumentAccess through the same central guard', async () => {
    const current = await fixture();
    const target = current.documents[0]!;
    const {signDevToken} = await import('../auth-dev.js');
    const token = await signDevToken({
      bucket: 'default', documentId: target.documentId, role: 'owner',
      treeGrants: [grant(current.treeId, 'viewer')],
    });
    const req = {headers: {authorization: `Bearer ${token}`}} as never;
    await expect(requireTreeContentAccess(req, target.documentId, 'read')).resolves.toMatchObject({
      documentId: target.documentId, role: 'owner',
    });
    await expect(requireDocumentAccess(req, target.documentId, 'write')).rejects.toEqual(
      expect.objectContaining({status: 403, code: 'TreeForbidden'}),
    );
  });
});
