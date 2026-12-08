#!/usr/bin/env node
/**
 * Local canonical (schema-3) tree seed for the viewer read-only proof.
 *
 * Creates one published tree template pin, a tree document with a root and
 * three document-backed sections, and prints:
 *
 *   - the owner URL:  http://localhost:5173/tree/<id>
 *   - a scoped viewer URL binding the three section nodes:
 *       http://localhost:5173/tree/<id>?scoped=viewer&bindings=<node>:<doc>,...
 *
 * The viewer URL mints one tree-projection token per binding plus one content
 * token per selected editor. Three bindings stay under the dev mint limit of
 * 10/minute while still proving more than one canonical section.
 *
 * Safe to run repeatedly; each run creates a new tree and template version row.
 *
 * Usage:
 *   DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/flowdoc_tree_dev \
 *     node scripts/tree-local-seed.mjs
 */
import {createHash, randomUUID} from 'node:crypto';
import process from 'node:process';

import pg from 'pg';

const connectionString = process.env.DATABASE_URL?.trim();
if (!connectionString) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const webOrigin = (process.env.WEB_ORIGIN ?? 'http://localhost:5173').replace(/\/$/, '');
const pool = new pg.Pool({connectionString});
const runId = randomUUID().slice(0, 8);
const templateId = `local/tree-viewer-readonly-${runId}`;
const templateVersion = '1.0.0';

const OWNER_CAPABILITIES = ['read', 'comment', 'edit', 'review', 'manage_tree'];
const EDITOR_CAPABILITIES = ['read', 'comment', 'edit'];
const VIEWER_CAPABILITIES = ['read'];
const NODE_ACL = {
  owner: OWNER_CAPABILITIES,
  editor: EDITOR_CAPABILITIES,
  viewer: VIEWER_CAPABILITIES,
};

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}
function hash(manifest) {
  return createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex');
}

function placement(key, label) {
  return {
    key,
    type: 'document',
    label: {en: label},
    acl: NODE_ACL,
    children: [],
    authoring: {initial: 'included'},
  };
}

const manifest = {
  schema: 3,
  kind: 'tree',
  id: templateId,
  version: templateVersion,
  defaultLocale: 'en',
  label: {en: 'Viewer read-only proof'},
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: OWNER_CAPABILITIES},
    editor: {label: {en: 'Editor'}, capabilities: EDITOR_CAPABILITIES},
    viewer: {label: {en: 'Viewer'}, capabilities: VIEWER_CAPABILITIES},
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
    document: {label: {en: 'Section'}, content: {kind: 'document'}},
  },
  tree: {
    root: {
      key: 'root',
      type: 'document',
      label: {en: 'Agreement'},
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
        placement('scope', 'Scope of work'),
        placement('appendix', 'Appendix'),
        placement('notes', 'Internal notes'),
      ],
    },
  },
};

function doc(suffix, title) {
  return {
    id: randomUUID(),
    bucket: 'default',
    key: `.flowdoc-tree/local-viewer-${runId}/${suffix}`,
    title,
  };
}

const tree = doc('tree', 'Viewer proof tree');
const sections = [
  {key: 'scope', label: 'Scope of work', document: doc('scope', 'Scope of work')},
  {key: 'appendix', label: 'Appendix', document: doc('appendix', 'Appendix')},
  {key: 'notes', label: 'Internal notes', document: doc('notes', 'Internal notes')},
];
const root = {
  id: randomUUID(),
  key: 'root',
  label: 'Agreement',
  position: 0,
  document: doc('root', 'Agreement'),
};
const nodes = [
  {...root, parentId: null, placementKey: 'root'},
  ...sections.map((section, index) => ({
    id: randomUUID(),
    key: section.key,
    label: section.label,
    position: index,
    parentId: root.id,
    placementKey: section.key,
    document: section.document,
  })),
];

const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query(
    `INSERT INTO buckets (name) VALUES ('default') ON CONFLICT (name) DO NOTHING`,
  );
  await client.query(
    `INSERT INTO templates
       (template_id, version, scope, bucket, status, label, manifest,
        manifest_hash, schema_version, published_at)
     VALUES ($1, $2, 'deployment', NULL, 'published', $3::jsonb, $4::jsonb,
             $5, 3, now())
     ON CONFLICT (template_id, version) DO UPDATE
       SET status = EXCLUDED.status,
           label = EXCLUDED.label,
           manifest = EXCLUDED.manifest,
           manifest_hash = EXCLUDED.manifest_hash,
           schema_version = EXCLUDED.schema_version,
           published_at = EXCLUDED.published_at`,
    [
      templateId,
      templateVersion,
      JSON.stringify(manifest.label),
      JSON.stringify(manifest),
      hash(manifest),
    ],
  );
  for (const document of [tree, ...nodes.map((node) => node.document)]) {
    await client.query(
      `INSERT INTO documents (id, bucket, key, title) VALUES ($1, $2, $3, $4)`,
      [document.id, document.bucket, document.key, document.title],
    );
  }
  await client.query(
    `INSERT INTO document_trees
       (document_id, tree_version, template_id, template_version,
        template_manifest_hash, migration_state)
     VALUES ($1, 1, $2, $3, $4, 'complete')`,
    [tree.id, templateId, templateVersion, hash(manifest)],
  );
  for (const node of nodes) {
    await client.query(
      `INSERT INTO document_tree_content
         (content_document_id, tree_document_id)
       VALUES ($1, $2)`,
      [node.document.id, tree.id],
    );
    await client.query(
      `INSERT INTO document_nodes
         (id, document_id, parent_id, position, kind, label,
          content_document_id, content, placement_key, section_type_key, acl)
       VALUES ($1, $2, $3, $4, 'section', $5, $6,
               '{"kind":"document","template":null}'::jsonb, $7, 'document',
               '{}'::jsonb)`,
      [
        node.id,
        tree.id,
        node.parentId,
        node.position,
        node.label,
        node.document.id,
        node.placementKey,
      ],
    );
  }
  await client.query('COMMIT');
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}

const bindings = sections
  .map((section) => {
    const node = nodes.find((candidate) => candidate.key === section.key);
    return `${node.id}:${node.document.id}`;
  })
  .join(',');
const treeUrl = `${webOrigin}/tree/${tree.id}`;
const viewerUrl = `${treeUrl}?scoped=viewer&bindings=${bindings}`;

console.log(`tree:   ${tree.id}`);
console.log(`root:   ${root.id}`);
console.log(`url:    ${treeUrl}`);
console.log(`viewer: ${viewerUrl}`);
console.log('');
console.log('Proof overrides:');
console.log(`export TREE_URL="${treeUrl}"`);
console.log(`export TREE_VIEWER_URL="${viewerUrl}"`);
