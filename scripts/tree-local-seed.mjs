#!/usr/bin/env node
/**
 * Local Phase 1a seed: one tree with a visible branch and a hidden branch.
 * Prints the /tree/<id> URL. Safe to run repeatedly; each run creates a new tree.
 *
 * Usage:
 *   DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/flowdoc_tree_dev \
 *     node scripts/tree-local-seed.mjs
 */
import {randomUUID} from 'node:crypto';
import process from 'node:process';

import pg from 'pg';

const connectionString = process.env.DATABASE_URL?.trim();
if (!connectionString) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new pg.Pool({connectionString});
const runId = randomUUID().slice(0, 8);

const ownerAcl = {
  viewer: ['read'],
  editor: ['read', 'edit'],
  owner: ['read', 'edit', 'manage_tree'],
};
const hiddenAcl = {
  viewer: [],
  editor: [],
  owner: ['read', 'edit', 'manage_tree'],
};

function doc(bucket, key, title) {
  return {id: randomUUID(), bucket, key: `${key}-${runId}`, title};
}

const tree = doc('default', 'trees/agreement', 'Agreement tree');
const root = doc('default', 'trees/agreement/root', 'Agreement');
const scope = doc('default', 'trees/agreement/scope', 'Scope of work');
const appendix = doc('default', 'trees/agreement/appendix', 'Appendix');
const notes = doc('default', 'trees/agreement/notes', 'Internal notes');
const budget = doc('default', 'trees/agreement/budget', 'Budget');

const nodes = [
  {
    id: randomUUID(),
    parentId: null,
    position: 0,
    label: 'Agreement',
    content: root,
    acl: ownerAcl,
  },
  {
    id: randomUUID(),
    parentId: null,
    position: 0,
    label: 'Scope of work',
    content: scope,
    acl: ownerAcl,
  },
  {
    id: randomUUID(),
    parentId: null,
    position: 1,
    label: 'Appendix',
    content: appendix,
    acl: ownerAcl,
  },
  {
    id: randomUUID(),
    parentId: null,
    position: 2,
    label: 'Internal notes',
    content: notes,
    acl: hiddenAcl,
  },
  {
    id: randomUUID(),
    parentId: null,
    position: 0,
    label: 'Budget',
    content: budget,
    acl: hiddenAcl,
  },
];

// Link: root is the root; scope/appendix/notes are children of root; budget is
// a child of notes. Assigned after ids exist.
const rootNode = nodes[0];
const scopeNode = nodes[1];
const appendixNode = nodes[2];
const notesNode = nodes[3];
const budgetNode = nodes[4];
scopeNode.parentId = rootNode.id;
appendixNode.parentId = rootNode.id;
notesNode.parentId = rootNode.id;
budgetNode.parentId = notesNode.id;
scopeNode.position = 0;
appendixNode.position = 1;
notesNode.position = 2;
budgetNode.position = 0;

const documents = [tree, root, scope, appendix, notes, budget];

const snapshot = {
  schema: 1,
  rootId: rootNode.id,
  nodes: nodes.map((node) => ({
    id: node.id,
    parentId: node.parentId,
    position: node.position,
    kind: 'section',
    label: node.label,
    contentDocumentId: node.content.id,
    acl: node.acl,
  })),
};

const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query(
    `INSERT INTO buckets (name) VALUES ('default') ON CONFLICT (name) DO NOTHING`,
  );
  for (const document of documents) {
    await client.query(
      `INSERT INTO documents (id, bucket, key, title) VALUES ($1, $2, $3, $4)`,
      [document.id, document.bucket, document.key, document.title],
    );
  }
  await client.query(
    `INSERT INTO document_trees (document_id) VALUES ($1)`,
    [tree.id],
  );
  for (const node of nodes) {
    await client.query(
      `INSERT INTO document_nodes
         (id, document_id, parent_id, position, kind, label,
          content_document_id, acl)
       VALUES ($1, $2, $3, $4, 'section', $5, $6, $7::jsonb)`,
      [
        node.id,
        tree.id,
        node.parentId,
        node.position,
        node.label,
        node.content.id,
        JSON.stringify(node.acl),
      ],
    );
  }
  await client.query(
    `INSERT INTO document_tree_snapshots
       (document_id, tree_version, source, snapshot)
     VALUES ($1, 1, 'backfill', $2::jsonb)`,
    [tree.id, JSON.stringify(snapshot)],
  );
  await client.query('COMMIT');
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}

const treeUrl = `http://localhost:5173/tree/${tree.id}`;
const spikeUrl = `http://localhost:5173/dev/tree-spike?tree=${tree.id}`;

console.log(`tree:  ${tree.id}`);
console.log(`root:  ${rootNode.id}`);
console.log(`url:   ${treeUrl}`);
console.log(`spike: ${spikeUrl}`);
console.log('');
console.log('Proof overrides:');
console.log(`export TREE_URL="${treeUrl}"`);
console.log(`export SPIKE_URL="${spikeUrl}"`);
