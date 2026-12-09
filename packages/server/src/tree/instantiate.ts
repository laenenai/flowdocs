import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {createDocumentRecord} from '../db.js';
import {pool} from '../db-pool.js';
import {insertVersionAt} from '../history-db.js';
import {createInitialState} from '../seed.js';
import {
  compileTreeTemplate,
  compiledNodeAcl,
  type TreeContentBond,
} from '../templates/tree-compile.js';
import {getExactTemplate} from '../templates/db.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {
  DENY_ALL_TREE_HOSTS,
  parseTreeTemplateManifest,
  type TreeHostRegistry,
  type TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {templateManifestHash} from '../templates/validate.js';
import {HttpError, type DocumentSummary} from '../types.js';
import type {TreeEventBus} from './event-bus.js';
import {invalidateTreeAfterCommit, type TreeRoomInvalidator} from './connection-invalidator.js';
import {buildSectionContent, type SectionSeedBlock} from './section-content.js';
import {buildTreeSnapshot} from './snapshot.js';
import type {NodeAcl, TreeNodeRow} from './types.js';
import {writeTreeVersion} from './version-writer.js';

function pinOf(record: TemplateRecord): TreeTemplatePin {
  return {
    id: record.templateId,
    version: record.version,
    manifestHash: record.manifestHash,
  };
}

async function selectedTreeManifest(
  client: PoolClient,
  template: TemplateRecord,
  bucket: string,
  hostRegistry: TreeHostRegistry,
): Promise<{record: TemplateRecord; manifest: TreeTemplateManifest}> {
  const pin = pinOf(template);
  const record = await getExactTemplate(pin.id, pin.version, {
    bucket,
    statuses: ['published'],
    db: client,
  });
  if (record === null) {
    throw new HttpError(404, 'Tree template not found', 'TemplateNotFound');
  }
  if (
    record.manifestHash !== pin.manifestHash ||
    templateManifestHash(record.manifest) !== record.manifestHash
  ) {
    throw new Error('The exact tree template pin does not match its standalone registry record');
  }
  const manifest = parseTreeTemplateManifest(record.manifest, hostRegistry);
  if (manifest.id !== record.templateId || manifest.version !== record.version) {
    throw new Error('Tree template identity does not match its exact registry pin');
  }
  return {record, manifest};
}

async function createdHistory(
  client: PoolClient,
  documentId: string,
  state: Uint8Array,
  actor: Actor,
): Promise<void> {
  const inserted = await insertVersionAt(
    documentId,
    actor,
    [actor],
    'Document created',
    state,
    new Date(),
    undefined,
    client,
  );
  if (inserted === null) throw new Error(`Could not record creation history for ${documentId}`);
}

export async function instantiateTree(input: {
  id: string;
  bucket: string;
  key: string;
  title: string;
  owner: Actor;
  actor: Actor;
  template: TemplateRecord;
  locale?: string;
  includePlacements?: string[];
  excludePlacements?: string[];
  hostRegistry?: TreeHostRegistry;
  bus: TreeEventBus;
  invalidator?: Pick<TreeRoomInvalidator, 'invalidateTree'>;
}): Promise<{
  document: DocumentSummary;
  treeVersion: 1;
  rootId: string;
  template: TreeTemplatePin;
  placementMap: Record<string, string>;
}> {
  const client = await pool.connect();
  let result: {
    document: DocumentSummary;
    treeVersion: 1;
    rootId: string;
    template: TreeTemplatePin;
    placementMap: Record<string, string>;
    eventSeq: number;
  };
  try {
    await client.query('BEGIN');
    const selected = await selectedTreeManifest(
      client,
      input.template,
      input.bucket,
      input.hostRegistry ?? DENY_ALL_TREE_HOSTS,
    );
    const compiled = compileTreeTemplate({
      manifest: selected.manifest,
      includePlacements: input.includePlacements,
      excludePlacements: input.excludePlacements,
      locale: input.locale,
      createId: () => randomUUID(),
    });

    const containerState = createInitialState();
    const created = await createDocumentRecord(
      input.id,
      input.bucket,
      input.key,
      input.title,
      containerState,
      {client, createdBy: input.owner.id, createdByName: input.owner.name},
    );
    const document: DocumentSummary = {...created, kind: 'tree'};
    await createdHistory(client, input.id, containerState, input.actor);
    await client.query(
      `INSERT INTO document_trees
        (document_id, tree_version, template_id, template_version,
         template_manifest_hash)
       VALUES ($1, 1, $2, $3, $4)`,
      [input.id, selected.record.templateId, selected.record.version, selected.record.manifestHash],
    );

    const rows: TreeNodeRow[] = [];
    for (const node of compiled.nodes) {
      const acl = compiledNodeAcl(selected.manifest, node.placementKey!) as NodeAcl;
      let blocks: SectionSeedBlock[] = [];
      if (node.content.kind === 'document') {
        const contentDocumentId = node.contentDocumentId!;
        const key = `.flowdoc-tree/${input.id}/${node.id}`;
        const sectionType = selected.manifest.sectionTypes[node.sectionTypeKey]!;
        const built = buildSectionContent({
          sectionType,
          locale: input.locale ?? selected.manifest.defaultLocale,
          createBlockId: () => randomUUID(),
        });
        blocks = built.blocks;
        await createDocumentRecord(
          contentDocumentId,
          input.bucket,
          key,
          node.label,
          built.state,
          {client, createdBy: input.owner.id, createdByName: input.owner.name},
        );
        await createdHistory(client, contentDocumentId, built.state, input.owner);
        await client.query(
          `INSERT INTO document_tree_content (content_document_id, tree_document_id)
           VALUES ($1, $2)`,
          [contentDocumentId, input.id],
        );
      }
      await client.query(
        `INSERT INTO document_nodes
          (id, document_id, parent_id, position, kind, label,
           content_document_id, content, placement_key, section_type_key, acl)
         VALUES ($1, $2, $3, $4, 'section', $5, $6, $7::jsonb, $8, $9, $10::jsonb)`,
        [
          node.id,
          input.id,
          node.parentId,
          node.position,
          node.label,
          node.contentDocumentId,
          JSON.stringify(node.content satisfies TreeContentBond),
          node.placementKey,
          node.sectionTypeKey,
          JSON.stringify(acl),
        ],
      );
      for (const block of blocks) {
        await client.query(
          `INSERT INTO tree_section_blocks
             (tree_document_id, node_id, block_id, block_key, block_type,
              ordinal, required, readonly, locked, label, instructions,
              placement, section_type_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb,
                   $12, $13)`,
          [
            input.id,
            node.id,
            block.blockId,
            block.blockKey,
            block.blockType,
            block.ordinal,
            block.required,
            block.readonly,
            block.locked,
            JSON.stringify(block.label),
            block.instructions === null ? null : JSON.stringify(block.instructions),
            node.placementKey,
            node.sectionTypeKey,
          ],
        );
      }
      rows.push({
        id: node.id,
        documentId: input.id,
        parentId: node.parentId,
        position: node.position,
        kind: 'section',
        label: node.label,
        contentDocumentId: node.contentDocumentId,
        content: node.content,
        placementKey: node.placementKey,
        sectionTypeKey: node.sectionTypeKey,
        blocks,
        acl,
      });
    }

    const snapshot = buildTreeSnapshot(rows, {
      source: 'instantiate',
      template: pinOf(selected.record),
      manifest: selected.manifest,
    });
    const audit = await writeTreeVersion(client, {
      documentId: input.id,
      treeVersion: 1,
      source: 'instantiate',
      actor: input.actor,
      event: {
        type: 'tree.instantiated',
        treeVersion: 1,
        at: new Date().toISOString(),
      },
      snapshot,
    });
    await client.query('COMMIT');
    result = {
      document,
      treeVersion: 1,
      rootId: compiled.rootId,
      template: pinOf(selected.record),
      placementMap: compiled.placementMap,
      eventSeq: audit.eventSeq,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  await invalidateTreeAfterCommit(input.id, result.eventSeq, input.invalidator);
  await input.bus.publish({
    documentId: input.id,
    eventSeq: result.eventSeq,
    treeVersion: 1,
  });
  const {eventSeq: _eventSeq, ...response} = result;
  return response;
}
