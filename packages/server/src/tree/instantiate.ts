import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {createDocumentFromTemplate, createDocumentRecord} from '../db.js';
import {pool} from '../db-pool.js';
import {insertVersionAt} from '../history-db.js';
import {createInitialState} from '../seed.js';
import {
  compileTreeTemplate,
  compiledNodeAcl,
  treeContentTemplateRefs,
  type TreeContentBond,
} from '../templates/tree-compile.js';
import {getExactTemplate} from '../templates/db.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {buildTemplateState} from '../templates/instantiate.js';
import {
  DENY_ALL_TREE_HOSTS,
  parseTreeTemplateManifest,
  type TreeHostRegistry,
  type TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import {
  assertDocumentTemplateManifest,
  type DocumentTemplateManifest,
  type TemplateRecord,
} from '../templates/types.js';
import {parseTemplateManifest, templateManifestHash} from '../templates/validate.js';
import {HttpError, type DocumentSummary} from '../types.js';
import type {TreeEventBus} from './event-bus.js';
import {invalidateTreeAfterCommit, type TreeRoomInvalidator} from './connection-invalidator.js';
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

function templateKey(id: string, version: string): string {
  return `${id}@${version}`;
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
    record.schemaVersion !== 3 ||
    record.manifest.schema !== 3 ||
    record.manifest.kind !== 'tree' ||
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

async function selectedNestedTemplate(
  client: PoolClient,
  bucket: string,
  ref: {id: string; version: string},
): Promise<{record: TemplateRecord; manifest: DocumentTemplateManifest; pin: TreeTemplatePin}> {
  const record = await getExactTemplate(ref.id, ref.version, {
    bucket,
    statuses: ['published'],
    db: client,
  });
  if (record === null) throw new Error(`Nested document template ${templateKey(ref.id, ref.version)} is unavailable`);
  if (
    record.schemaVersion === 3 ||
    record.manifest.schema === 3 ||
    templateManifestHash(record.manifest) !== record.manifestHash
  ) {
    throw new Error('Schema-3 nesting or a nested registry hash mismatch is forbidden');
  }
  const manifest = assertDocumentTemplateManifest(parseTemplateManifest(record.manifest));
  if (manifest.id !== record.templateId || manifest.version !== record.version) {
    throw new Error('Nested document template identity does not match its exact pin');
  }
  return {record, manifest, pin: pinOf(record)};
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
    const nested = new Map<string, {
      record: TemplateRecord;
      manifest: DocumentTemplateManifest;
      pin: TreeTemplatePin;
    }>();
    for (const ref of treeContentTemplateRefs({
      manifest: selected.manifest,
      includePlacements: input.includePlacements,
      excludePlacements: input.excludePlacements,
    })) {
      const loaded = await selectedNestedTemplate(client, input.bucket, ref);
      nested.set(templateKey(ref.id, ref.version), loaded);
    }
    const compiled = compileTreeTemplate({
      manifest: selected.manifest,
      includePlacements: input.includePlacements,
      excludePlacements: input.excludePlacements,
      locale: input.locale,
      nestedTemplates: new Map([...nested].map(([key, value]) => [key, value.pin])),
      createId: () => randomUUID(),
    });

    const containerState = createInitialState();
    const document = await createDocumentRecord(
      input.id,
      input.bucket,
      input.key,
      input.title,
      containerState,
      {client, createdBy: input.owner.id, createdByName: input.owner.name},
    );
    await createdHistory(client, input.id, containerState, input.actor);
    await client.query(
      `INSERT INTO document_trees
        (document_id, tree_version, template_id, template_version,
         template_manifest_hash, migration_state)
       VALUES ($1, 1, $2, $3, $4, $5)`,
      [input.id, selected.record.templateId, selected.record.version, selected.record.manifestHash, 'complete'],
    );

    const rows: TreeNodeRow[] = [];
    for (const node of compiled.nodes) {
      const acl = compiledNodeAcl(selected.manifest, node.placementKey!) as NodeAcl;
      if (node.content.kind === 'document') {
        const contentDocumentId = node.contentDocumentId!;
        const key = `.flowdoc-tree/${input.id}/${node.id}`;
        const nestedPin = node.content.template;
        let contentState: Uint8Array;
        if (nestedPin === null) {
          contentState = createInitialState();
          await createDocumentRecord(
            contentDocumentId,
            input.bucket,
            key,
            node.label,
            contentState,
            {client, createdBy: input.owner.id, createdByName: input.owner.name},
          );
        } else {
          const nestedTemplate = nested.get(templateKey(nestedPin.id, nestedPin.version))!;
          const built = buildTemplateState(nestedTemplate.manifest, input.locale);
          contentState = built.state;
          await createDocumentFromTemplate({
            id: contentDocumentId,
            bucket: input.bucket,
            key,
            title: node.label,
            state: contentState,
            template: nestedTemplate.record,
            sections: built.sections,
            blocks: built.blocks,
            createdBy: input.owner.id,
            createdByName: input.owner.name,
            client,
          });
        }
        await createdHistory(client, contentDocumentId, contentState, input.actor);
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
        acl,
      });
    }

    const snapshot = buildTreeSnapshot(rows, {
      source: 'instantiate', template: pinOf(selected.record), manifest: selected.manifest,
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
