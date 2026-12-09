import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {afterAll,describe,expect,it} from 'vitest';

import {pool} from '../db-pool.js';
import {deleteTreeFixtures} from './test-fixtures.js';

const treeId = randomUUID();
const contentId = randomUUID();
const externalPrefix = `task11-external-${randomUUID()}`;

async function insertRealArtifacts(): Promise<void> {
  for (const id of [treeId,contentId]) {
    await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'Artifact graph')",[id,`task11/${id}`]);
  }
  await pool.query('INSERT INTO document_trees(document_id) VALUES($1)',[treeId]);
  await pool.query('INSERT INTO document_tree_content(content_document_id,tree_document_id) VALUES($1,$2)',[contentId,treeId]);
  const nodeId = randomUUID();
  await pool.query(`INSERT INTO document_nodes(id,document_id,position,label,content_document_id)
    VALUES($1,$2,0,'section',$3)`,[nodeId,treeId,contentId]);
  await pool.query(`INSERT INTO document_tree_snapshots(document_id,tree_version,source,snapshot)
    VALUES($1,2,'mutation',$2::jsonb)`,[treeId,JSON.stringify({
      kind: 'tree-snapshot', version: 1, rootId: nodeId,
      template: {id: 'test/tree', version: '1.0.0', manifestHash: 'hash'},
      nodes: [{id: nodeId, contentDocumentId: contentId}],
    })]);
  await pool.query(`INSERT INTO document_versions(document_id,version_seq,actor_id,actor_name,summary,state)
    VALUES($1,1,'actor','Actor','version',decode('00','hex'))`,[contentId]);
  const threadId = randomUUID();
  await pool.query(`INSERT INTO comment_threads(id,document_id,quote,body,author_id,author_name,anchor_kind,asset_id,asset_x,asset_y)
    VALUES($1,$2,'quote','comment','actor','Actor','image',$3,1,1)`,[threadId,contentId,randomUUID()]);
  await pool.query(`INSERT INTO comment_replies(id,thread_id,body,author_id,author_name)
    VALUES($1,$2,'reply','actor','Actor')`,[randomUUID(),threadId]);
  const assetId = randomUUID();
  await pool.query(`INSERT INTO document_assets(id,document_id,storage_key,mime_type,byte_size,sha256,width,height,key_version,provider,nonce,tag)
    VALUES($1,$2,'asset','image/png',1,$3,1,1,1,'local',decode('00','hex'),decode('00','hex'))`,[assetId,contentId,'a'.repeat(64)]);
  await pool.query(`INSERT INTO document_asset_variants(asset_id,variant,storage_key,mime_type,byte_size,sha256,width,height,encryption,wrapped_dek,key_version,provider,nonce,tag)
    VALUES($1,'thumb','thumb','image/png',1,$2,1,1,'app-aes-gcm-v1','wrapped',1,'local',decode('00','hex'),decode('00','hex'))`,[assetId,'b'.repeat(64)]);
  await pool.query(`INSERT INTO document_translations(document_id,language,source_hash,segments,provider)
    VALUES($1,'fr',$2,'[]','test')`,[contentId,'c'.repeat(64)]);
  await pool.query(`INSERT INTO flowdoc_imports(id,actor_id,bucket,key,document_id,title,profile,archive_sha256,status)
    VALUES($1,'actor','default',$2,$3,'import','archive',$4,'ready')`,[randomUUID(),`task11-import-${randomUUID()}`,contentId,'d'.repeat(64)]);
}

describe.skipIf(!TEST_DATABASE_URL)('reverse artifact graph',() => {
  afterAll(async () => {
    await pool.query('DELETE FROM tree_artifact_copies WHERE target_document_id=$1 OR id LIKE $2',[contentId,`${externalPrefix}-%`]).catch(() => undefined);
    await pool.query('DELETE FROM flowdoc_imports WHERE document_id=$1',[contentId]).catch(() => undefined);
    await deleteTreeFixtures([treeId,contentId]).catch(() => undefined);
    await pool.end();
  });

  it('registers snapshots, versions, comments, replies, assets, renditions, translations, anchors, staging, and descriptors at insert',async () => {
    await insertRealArtifacts();
    const kinds = await pool.query('SELECT DISTINCT copy_kind FROM tree_artifact_copies WHERE target_document_id=$1',[contentId]);
    expect(kinds.rows.map((row) => row.copy_kind).sort()).toEqual([
      'anchor','asset','comment','descriptor','rendition','reply','snapshot','staging','translation','version',
    ]);
  });

  it('registers export, support, backup, search, cache, log, and metric identifiers without content bytes',async () => {
    const kinds = ['export','support','backup','search','cache','log','metric'] as const;
    for (const kind of kinds) {
      const retentionClass = kind === 'export' || kind === 'backup' ? 'backups' : kind === 'support' ? 'support' : kind === 'log' ? 'logs' : kind === 'metric' ? 'metrics' : 'content';
      await pool.query('SELECT tree_register_artifact($1,$2,$3,$4,$5,$6,now())',
        [`${externalPrefix}-${kind}`,kind,contentId,retentionClass,`${kind}-owner`,false]);
    }
    const registered = await pool.query('SELECT copy_kind,target_document_id,tree_document_id FROM tree_artifact_copies WHERE id LIKE $1',[`${externalPrefix}-%`]);
    expect(registered.rows.map((row) => row.copy_kind).sort()).toEqual([...kinds].sort());
    expect(registered.rows.every((row) => row.target_document_id === contentId && row.tree_document_id === treeId)).toBe(true);
  });
});
