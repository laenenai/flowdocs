import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';

import pg from 'pg';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

import {pool} from '../db-pool.js';
import {getDocument} from '../db.js';

const DB_URL = TEST_DATABASE_URL!;
const runtimeName = 'flowdoc_task11_app_runtime';
const retentionName = 'flowdoc_task11_app_retention';
let restricted: pg.Pool | undefined;
const exec = promisify(execFile);

function roleUrl(role: string): string {
  const url = new URL(DB_URL);
  url.username = role;
  url.password = 'task11-role-password';
  return url.toString();
}

describe.skipIf(!TEST_DATABASE_URL)('production runtime and retention role provisioning',() => {
  beforeAll(async () => {
    for (const name of [runtimeName,retentionName]) {
      await pool.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${name}') THEN
          CREATE ROLE ${name} LOGIN PASSWORD 'task11-role-password';
        END IF;
      END $$`);
    }
    await pool.query(`GRANT flowdoc_tree_runtime TO ${runtimeName}`);
    await pool.query(`GRANT flowdoc_tree_retention TO ${retentionName}`);
    restricted = new pg.Pool({connectionString: roleUrl(runtimeName),max: 1});
  });

  afterAll(async () => {
    await restricted?.end().catch(() => undefined);
    await pool.query(`REVOKE flowdoc_tree_runtime FROM ${runtimeName}`).catch(() => undefined);
    await pool.query(`REVOKE flowdoc_tree_retention FROM ${retentionName}`).catch(() => undefined);
    await pool.query(`DROP ROLE IF EXISTS ${runtimeName}`).catch(() => undefined);
    await pool.query(`DROP ROLE IF EXISTS ${retentionName}`).catch(() => undefined);
    await pool.end();
  });

  it('enqueues, drains, and consumes the invalidation outbox as runtime',async () => {
    const treeId=randomUUID();
    const contentId=randomUUID();
    const invalidationId=randomUUID();
    await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'Runtime outbox tree')",[treeId,`task11/tree/${treeId}`]);
    await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'Runtime outbox content')",[contentId,`task11/content/${contentId}`]);
    await pool.query("INSERT INTO document_trees(document_id) VALUES($1)",[treeId]);
    const client=await restricted!.connect();
    try {
      await client.query(
        `INSERT INTO tree_content_invalidations
           (id,content_document_id,tree_document_id,node_id,actor_id,actor_name,section_digest)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [invalidationId,contentId,treeId,'node-1','runtime-actor','Runtime',"sha256:runtime"],
      );
      const selected=await client.query<{id:string}>(
        'SELECT id FROM tree_content_invalidations WHERE id=$1',
        [invalidationId],
      );
      expect(selected.rows).toEqual([{id:invalidationId}]);
      await client.query(
        'UPDATE tree_content_invalidations SET processed_at=now() WHERE id=$1',
        [invalidationId],
      );
      await client.query(
        'DELETE FROM tree_content_invalidations WHERE id=$1',
        [invalidationId],
      );
      await expect(
        client.query('DELETE FROM tree_section_signoffs'),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      client.release();
      await pool.query('DELETE FROM tree_content_invalidations WHERE tree_document_id=$1',[treeId]);
      await pool.query('DELETE FROM document_trees WHERE document_id=$1',[treeId]);
      await pool.query('DELETE FROM documents WHERE id=ANY($1::text[])',[[treeId,contentId]]);
    }
  });

  it('serves a real app document read as runtime and proves production role gates as separate users',async () => {
    const id = randomUUID();
    await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'Restricted read')",[id,`task11/${id}`]);
    const client = await restricted!.connect();
    try {
      expect((await getDocument(id,client))?.id).toBe(id);
      await expect(client.query("UPDATE tree_security_ledger SET actor_id='forged'"))
        .rejects.toThrow(/permission denied/i);
    } finally {
      client.release();
    }
    const script = `const m=await import('./src/db-pool.ts');
      if(!await m.hasRestrictedRuntimeDatabaseRole()) throw new Error('runtime role rejected');
      await m.assertRetentionDatabaseRole();
      await Promise.all([m.pool.end(),m.retentionPool.end()]);`;
    const {stdout,stderr} = await exec(process.execPath,['--import','tsx','--input-type=module','-e',script],{
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'production',AUTH_MODE: 'jwt',AUTH_ISSUER: 'https://issuer.invalid',
        AUTH_JWKS_URL: 'https://issuer.invalid/jwks',AUTH_SERVICE_TOKEN: 'service-token',
        ENCRYPTION_PROVIDER: 'openbao',STORAGE_PROVIDER: 's3',REDIS_URL: 'redis://127.0.0.1:6379',
        S3_BUCKET: 'test',S3_ACCESS_KEY_ID: 'test',S3_SECRET_ACCESS_KEY: 'test',
        FLOWDOC_RUNTIME_DATABASE_URL: roleUrl(runtimeName),
        FLOWDOC_RETENTION_DATABASE_URL: roleUrl(retentionName),
      },
      timeout: 15_000,
    });
    expect(stderr).toBe('');
    expect(stdout).toBe('');
    await pool.query('DELETE FROM documents WHERE id=$1',[id]);
  },20_000);
});
