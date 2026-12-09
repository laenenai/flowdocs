import {randomUUID} from 'node:crypto';

import {$getBlockId} from '@lexical/extension';
import {$createTextNode, $getRoot, $isElementNode} from 'lexical';
import * as Y from 'yjs';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {documentPersistence} from '../document-persistence.js';
import {readStoredState} from '../document-store.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {publishTemplate} from '../templates/db.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import type {TreeClaims} from './claims.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {loadReviewTree, loadSectionRequirement} from './review-db.js';
import {acceptSection, submitSection} from './section-review.js';

export const reviewOwner: Actor = {id: 'review-owner', name: 'Tree Owner'};
export const reviewAuthor: Actor = {id: 'review-author', name: 'Section Author'};
export const reviewReviewer: Actor = {
  id: 'review-reviewer',
  name: 'Section Reviewer',
};
export const reviewEditor: Actor = {id: 'review-editor', name: 'Editor'};

export const ownerClaims: TreeClaims = {
  role: 'owner',
  scope: 'tree-wide',
  binding: {},
};
export const authorClaims: TreeClaims = {
  role: 'editor',
  scope: 'tree-wide',
  binding: {},
};
export const reviewerClaims: TreeClaims = {
  role: 'reviewer',
  scope: 'tree-wide',
  binding: {},
};

export function reviewManifest(id: string): TreeTemplateManifest {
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
        checks: [
          {
            id: 'items_min_rows',
            kind: 'table_min_rows',
            block: 'items',
            min: 1,
            message: 'Add at least one item.',
          },
        ],
        review: 'optional',
      },
      note: {
        label: 'Note',
        content: {kind: 'document'},
        blocks: [],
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

export type ReviewFixture = {
  documentId: string;
  rootId: string;
  overviewNodeId: string;
  contentDocumentId: string;
  summaryBlockId: string;
  treeVersion: number;
  bus: MemoryTreeEventBus;
  placementMap: Record<string, string>;
};

export async function setReviewSummary(
  fixture: Pick<ReviewFixture, 'contentDocumentId' | 'summaryBlockId'>,
  text: string,
  actor: Actor = reviewAuthor,
  options: {history?: boolean} = {},
): Promise<void> {
  const state = await readStoredState(fixture.contentDocumentId, pool);
  if (state === null) throw new Error('Section content state missing');
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, fixture.contentDocumentId);
  try {
    editor.update(
      () => {
        for (const node of $getRoot().getChildren()) {
          if (
            $getBlockId(node) === fixture.summaryBlockId &&
            $isElementNode(node)
          ) {
            node.clear();
            node.append($createTextNode(text));
          }
        }
      },
      {discrete: true},
    );
    await documentPersistence.storeRevision({
      documentId: fixture.contentDocumentId,
      state: Y.encodeStateAsUpdate(doc),
      instanceId: 'section-review-test',
      ...(options.history === false
        ? {}
        : {
            history: {
              actor,
              actors: [actor],
              summary: 'Edit the section summary',
            },
          }),
    });
  } finally {
    bound.dispose();
    doc.destroy();
  }
}

export function createReviewHarness(prefix: string) {
  const treeIds = new Set<string>();
  const templateIds = new Set<string>();
  const buses = new Set<MemoryTreeEventBus>();
  let template: TemplateRecord;

  async function instantiateReviewTree(
    record: TemplateRecord,
  ): Promise<ReviewFixture> {
    const documentId = randomUUID();
    treeIds.add(documentId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    buses.add(bus);
    const created = await instantiateTree({
      id: documentId,
      bucket: 'default',
      key: `tree-review/${prefix}/${documentId}`,
      title: 'Review tree',
      owner: reviewOwner,
      actor: reviewAuthor,
      template: record,
      bus,
    });
    const overviewNodeId =
      created.placementMap.overview ?? created.rootId;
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
    const row = target.rows[0];
    const root = row === undefined
      ? await pool.query<{content_document_id: string | null}>(
          `SELECT content_document_id FROM document_nodes
            WHERE document_id = $1 AND parent_id IS NULL`,
          [documentId],
        )
      : undefined;
    return {
      documentId,
      rootId: created.rootId,
      overviewNodeId,
      contentDocumentId:
        row?.content_document_id ?? root?.rows[0]?.content_document_id ?? '',
      summaryBlockId: row?.block_id ?? '',
      treeVersion: created.treeVersion,
      bus,
      placementMap: created.placementMap,
    };
  }

  async function newTree(): Promise<ReviewFixture> {
    return instantiateReviewTree(template);
  }

  async function newTreeWithManifest(
    manifestFor: (id: string) => TreeTemplateManifest,
  ): Promise<ReviewFixture> {
    const id = `${prefix}-${randomUUID()}`;
    templateIds.add(id);
    const record = await publishTemplate({
      manifest: manifestFor(id),
      scope: 'deployment',
    });
    return instantiateReviewTree(record);
  }

  async function setSummary(
    fixture: ReviewFixture,
    text: string,
    options: {history?: boolean} = {},
  ): Promise<void> {
    await setReviewSummary(fixture, text, reviewAuthor, options);
  }

  async function requirement(
    fixture: ReviewFixture,
    nodeId = fixture.overviewNodeId,
  ) {
    const loaded = await loadReviewTree(pool, fixture.documentId);
    return loadSectionRequirement(loaded, nodeId, {
      claims: reviewerClaims,
      actor: reviewReviewer,
    });
  }

  async function digest(
    fixture: ReviewFixture,
    nodeId = fixture.overviewNodeId,
  ): Promise<string> {
    return (await requirement(fixture, nodeId)).digest;
  }

  async function state(
    fixture: ReviewFixture,
    nodeId = fixture.overviewNodeId,
  ): Promise<string> {
    return (await requirement(fixture, nodeId)).state;
  }

  async function submit(
    fixture: ReviewFixture,
    nodeId = fixture.overviewNodeId,
  ): Promise<void> {
    await submitSection({
      documentId: fixture.documentId,
      nodeId,
      expectedDigest: await digest(fixture, nodeId),
      actor: reviewAuthor,
      claims: authorClaims,
    });
  }

  async function accept(
    fixture: ReviewFixture,
    nodeId = fixture.overviewNodeId,
  ): Promise<void> {
    await submit(fixture, nodeId);
    await acceptSection({
      documentId: fixture.documentId,
      nodeId,
      expectedDigest: await digest(fixture, nodeId),
      actor: reviewReviewer,
      claims: reviewerClaims,
    });
  }

  async function setup(
    manifestFor?: (id: string) => TreeTemplateManifest,
  ): Promise<void> {
    const id = `${prefix}-${randomUUID()}`;
    templateIds.add(id);
    template = await publishTemplate({
      manifest: manifestFor?.(id) ?? reviewManifest(id),
      scope: 'deployment',
    });
  }

  async function cleanup(): Promise<void> {
    const ids = [...treeIds];
    for (const bus of buses) await bus.stop();
    const content = await pool.query<{content_document_id: string}>(
      `SELECT content_document_id FROM document_nodes
        WHERE document_id = ANY($1::text[]) AND content_document_id IS NOT NULL`,
      [ids],
    );
    const contentIds = content.rows.map((row) => row.content_document_id);
    await pool.query(
      'DELETE FROM tree_section_blocks WHERE tree_document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM tree_section_block_lock_events WHERE tree_document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM tree_review_events WHERE tree_document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM tree_section_signoffs WHERE tree_document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM document_nodes WHERE document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM document_trees WHERE document_id = ANY($1::text[])',
      [ids],
    );
    await pool.query(
      'DELETE FROM documents WHERE id = ANY($1::text[]) OR id = ANY($2::text[])',
      [ids, contentIds],
    );
    await pool.query(
      'DELETE FROM templates WHERE template_id = ANY($1::text[])',
      [[...templateIds]],
    );
    await pool.end();
  }

  return {
    setup,
    newTree,
    newTreeWithManifest,
    setSummary,
    requirement,
    digest,
    state,
    submit,
    accept,
    cleanup,
  };
}
