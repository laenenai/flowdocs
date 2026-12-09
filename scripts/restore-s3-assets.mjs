#!/usr/bin/env node
/**
 * S3 asset-restore drill (review I9).
 *
 * The Task 17 restore drill covered Postgres PITR and the OpenBao
 * snapshot, but the OBJECT STORE leg stood in the local filesystem
 * provider — "restore from a real S3 backup" was never exercised. This
 * drill makes that leg runnable and runs it against a REAL S3-compatible
 * endpoint: the SeaweedFS gateway (the same image and bucket config the
 * s3-down chaos mode uses), driven through the application's own
 * upload/read pipeline.
 *
 * Sequence (backup -> wipe -> restore -> verify):
 *
 *   1. upload an asset through the API and read it back (the served
 *      object is the sharp-encoded rendition — the bytes object storage
 *      actually holds; encrypted at rest by the app);
 *   2. BACK UP every object in the bucket through the S3 API
 *      (ListObjectsV2 + GetObject) into S3_BACKUP_DIR, recording each
 *      key's sha256;
 *   3. WIPE the bucket through the S3 API (DeleteObject per key) and
 *      assert the application now fails CLOSED (404 — the documented
 *      readAsset contract: never partial plaintext);
 *   4. RESTORE the backed-up objects through the S3 API (PutObject per
 *      key, original bytes);
 *   5. verify the application serves the asset again, byte-identical
 *      (sha256 match with the baseline).
 *
 * Parameters (env) — the production mapping is documented in
 * docs/runbooks/disaster-recovery.md:
 *
 *   S3_ENDPOINT            default http://127.0.0.1:8333 (the drill stack)
 *   S3_BUCKET              default lexical-assets
 *   S3_ACCESS_KEY_ID       default lexical       (drill identity)
 *   S3_SECRET_ACCESS_KEY   default lexical-e2e-secret
 *   S3_FORCE_PATH_STYLE    default true
 *   S3_BACKUP_DIR          default a fresh temp dir
 *   RESTORE_API            default http://127.0.0.1:3001 (server-1)
 *   RESTORE_API_TOKEN      bearer JWT for every API call. Optional when the
 *                          drill boots its own stack (the harness mints one);
 *                          required with RESTORE_BOOT_STACK=0.
 *   RESTORE_BOOT_STACK     default 1 — boot the drill stack; set 0 to run
 *                          the same drill against an ALREADY-RUNNING
 *                          stack/endpoint (the production procedure).
 *
 * Exit codes: 0 pass, 1 assertion failure, 3 environment error.
 */
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {unwrapCreatedDocument} from './lib/document-create.mjs';
import {allocateFreePorts} from './lib/free-ports.mjs';
import {writeAuthOverride} from './lib/harness-auth.mjs';
import {createTokenIssuer} from './lib/token-issuer.mjs';

import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const COMPOSE_PROJECT = 'flowdoc-restore';
const MULTI_FILE = 'docker-compose.multi.yml';

let S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://127.0.0.1:8333';
const S3_BUCKET = process.env.S3_BUCKET ?? 'lexical-assets';
const S3_ACCESS_KEY_ID = process.env.S3_ACCESS_KEY_ID ?? 'lexical';
const S3_SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY ?? 'lexical-e2e-secret';
const S3_FORCE_PATH_STYLE = process.env.S3_FORCE_PATH_STYLE !== 'false';
const S3_BACKUP_DIR = process.env.S3_BACKUP_DIR ?? mkdtempSync(path.join(os.tmpdir(), 'flowdoc-s3-backup-'));
let RESTORE_API = process.env.RESTORE_API ?? 'http://127.0.0.1:3001';
const BOOT_STACK = process.env.RESTORE_BOOT_STACK !== '0';
let apiToken = (process.env.RESTORE_API_TOKEN ?? '').trim();
let issuer = null;

const runId = `${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;
let stackUp = false;
let stackFiles = [MULTI_FILE];
let passed = 0;

function log(line) {
  console.log(line);
}

function ok(line) {
  passed += 1;
  log(`ok - ${line}`);
}

function fail(message) {
  log(`FAIL - ${message}`);
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) {
    fail(message);
  }
}

function runCapture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd: ROOT, ...options});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      resolve({code: code ?? -1, signal, stdout, stderr});
    });
  });
}

async function runCaptureOk(command, args, options = {}) {
  const result = await runCapture(command, args, options);
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${result.code}: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function composeInherit(args) {
  return new Promise((resolve, reject) => {
    const compose = stackFiles.flatMap((file) => ['-f', file]);
    const child = spawn('docker', ['compose', '-p', COMPOSE_PROJECT, ...compose, ...args], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`docker compose ${args.join(' ')} exited ${code ?? signal}`));
    });
  });
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.text();
  let parsed = null;
  if (body !== '') {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = body;
    }
  }
  return {status: response.status, ok: response.ok, body: parsed};
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const apiHeaders = (extra = {}) => ({authorization: `Bearer ${apiToken}`, ...extra});

// The tiny 1x1 PNG used by the repo's smoke scripts (a real, processable image).
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Boots the drill stack: multi compose plus isolated S3/JWT/port overrides. */
async function bootStack() {
  const workDir = path.join(os.tmpdir(), 'opencode', `flowdoc-restore-s3-${randomUUID().slice(0, 8)}`);
  mkdirSync(workDir, {recursive: true});
  const override = path.join(workDir, 'compose.override.yml');
  const authFile = path.join(workDir, 'auth.yml');
  const [api1, api2, api3, s3Port] = await allocateFreePorts(4);
  RESTORE_API = `http://127.0.0.1:${api1}`;
  S3_ENDPOINT = `http://127.0.0.1:${s3Port}`;
  issuer = await createTokenIssuer({audience: 'flowdoc-restore'});
  writeAuthOverride(authFile, issuer);
  apiToken = await issuer.mint({
    actor: {id: 'restore-drill', name: 'Restore Drill'},
    bucket: 'default',
    role: 'owner',
  });

  const server = (name, apiPort) => `
  ${name}:
    ports: !override
      - "127.0.0.1:${apiPort}:3000"
    environment:
      STORAGE_PROVIDER: s3
      S3_ENDPOINT: http://seaweedfs:8333
      S3_BUCKET: ${S3_BUCKET}
      S3_REGION: us-east-1
      S3_ACCESS_KEY_ID: lexical
      S3_SECRET_ACCESS_KEY: lexical-e2e-secret
      S3_FORCE_PATH_STYLE: "true"
      S3_AUTO_CREATE_BUCKET: "false"
    depends_on:
      seaweedfs:
        condition: service_healthy
`;
  writeFileSync(
    override,
    `# Generated by scripts/restore-s3-assets.mjs — never commit.
services:
  seaweedfs:
    image: chrislusf/seaweedfs:latest
    command:
      - server
      - -dir=/data
      - -s3
      - -s3.port=8333
      - -s3.config=/etc/seaweedfs/s3.json
      - -master.port=9333
      - -volume.port=8080
      - -filer.port=8888
    volumes:
      - ${path.join(ROOT, 'docker', 'seaweedfs', 's3.json')}:/etc/seaweedfs/s3.json:ro
    ports: !override
      - "127.0.0.1:${s3Port}:8333"
    healthcheck:
      test: ["CMD-SHELL", "nc -z 127.0.0.1 8333"]
      interval: 2s
      timeout: 3s
      retries: 30
${server('server-1', api1)}${server('server-2', api2)}${server('server-3', api3)}
`,
  );
  stackFiles = [MULTI_FILE, override, authFile];
  log(`# stack: docker compose project "${COMPOSE_PROJECT}" (multi + SeaweedFS S3, api ${api1}, s3 ${s3Port})`);
  try {
    await runCapture('docker', ['compose', '-p', COMPOSE_PROJECT, ...stackFiles.flatMap((file) => ['-f', file]), 'down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // Nothing was running.
  }
  await new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      ['compose', '-p', COMPOSE_PROJECT, ...stackFiles.flatMap((file) => ['-f', file]), 'up', '-d', '--build', '--wait', '--wait-timeout', '600'],
      {cwd: ROOT, stdio: 'inherit'},
    );
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`compose up exited ${code ?? signal}`));
    });
  });
  stackUp = true;
}

async function waitForReady() {
  const deadline = Date.now() + 300_000;
  for (;;) {
    if (Date.now() > deadline) {
      fail(`instance readiness timed out: ${RESTORE_API}/api/ready`);
    }
    const result = await runCapture('curl', ['-fsS', '-o', '/dev/null', '-w', '%{http_code}', `${RESTORE_API}/api/ready`]);
    if (result.code === 0 && result.stdout === '200') {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function main() {
  log(`# s3 asset-restore drill ${runId}`);
  log(`# endpoint ${S3_ENDPOINT} bucket ${S3_BUCKET} backup dir ${S3_BACKUP_DIR}${BOOT_STACK ? '' : ' (RESTORE_BOOT_STACK=0: existing stack)'}`);

  if (BOOT_STACK) {
    await bootStack();
  } else if (apiToken === '') {
    fail('RESTORE_API_TOKEN is required when RESTORE_BOOT_STACK=0 targets an existing stack');
  }
  await waitForReady();

  const s3 = new S3Client({
    endpoint: S3_ENDPOINT,
    region: 'us-east-1',
    credentials: {
      accessKeyId: S3_ACCESS_KEY_ID,
      secretAccessKey: S3_SECRET_ACCESS_KEY,
    },
    forcePathStyle: S3_FORCE_PATH_STYLE,
  });

  // The servers start with S3_AUTO_CREATE_BUCKET=false so a slow SeaweedFS
  // S3 gateway cannot race instance startup. Create the drill bucket once the
  // stack is ready; an existing bucket is not an error.
  try {
    await s3.send(new CreateBucketCommand({Bucket: S3_BUCKET}));
  } catch (error) {
    const name = error && typeof error === 'object' ? error.name : '';
    if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') {
      throw error;
    }
  }

  try {
    // 1. Upload through the application and read the SERVED object back.
    const document = await fetchJson(`${RESTORE_API}/api/documents`, {
      method: 'POST',
      headers: apiHeaders({'content-type': 'application/json'}),
      body: JSON.stringify({title: `s3 restore drill ${runId}`}),
    });
    const documentId = unwrapCreatedDocument(document.body).id;
    const upload = await fetchJson(`${RESTORE_API}/api/documents/${documentId}/assets`, {
      method: 'POST',
      headers: apiHeaders({'content-type': 'image/png'}),
      body: TINY_PNG,
    });
    assert(upload.ok && upload.body?.asset?.id, `asset upload failed: ${JSON.stringify(upload.body)}`);
    const assetId = upload.body.asset.id;
    const baseline = await fetch(`${RESTORE_API}/api/documents/${documentId}/assets/${assetId}`, {headers: apiHeaders()});
    assert(baseline.ok, `baseline asset read failed: ${baseline.status}`);
    const baselineBytes = Buffer.from(await baseline.arrayBuffer());
    assert(
      baselineBytes.subarray(0, 8).equals(PNG_MAGIC),
      `the served object lost its PNG magic: ${baselineBytes.subarray(0, 8).toString('hex')}`,
    );
    const baselineSha = sha256(baselineBytes);
    ok(`baseline: asset uploaded through the app and served back (${baselineBytes.length} bytes, sha256 ${baselineSha.slice(0, 12)}…; encrypted at rest)`);

    // 2. BACK UP every object through the S3 API.
    mkdirSync(S3_BACKUP_DIR, {recursive: true});
    const listed = await s3.send(new ListObjectsV2Command({Bucket: S3_BUCKET}));
    const objects = (listed.Contents ?? []).map((object) => ({key: object.Key, size: object.Size}));
    assert(objects.length > 0, 'the bucket has no objects to back up');
    const backup = [];
    for (const object of objects) {
      const got = await s3.send(new GetObjectCommand({Bucket: S3_BUCKET, Key: object.key}));
      const bytes = Buffer.from(await got.Body.transformToByteArray());
      const file = path.join(S3_BACKUP_DIR, object.key.replaceAll('/', '__'));
      writeFileSync(file, bytes);
      backup.push({key: object.key, file, sha256: sha256(bytes), size: bytes.length});
    }
    ok(`backup: ${backup.length} object(s) listed and downloaded through the S3 API into ${S3_BACKUP_DIR}`);

    // 3. WIPE the bucket through the S3 API, then the app must fail closed.
    for (const object of backup) {
      await s3.send(new DeleteObjectCommand({Bucket: S3_BUCKET, Key: object.key}));
    }
    const afterWipe = await s3.send(new ListObjectsV2Command({Bucket: S3_BUCKET}));
    assert((afterWipe.Contents ?? []).length === 0, 'the wipe left objects behind');
    const wipedRead = await fetch(`${RESTORE_API}/api/documents/${documentId}/assets/${assetId}`, {headers: apiHeaders()});
    assert(wipedRead.status === 404, `expected a fail-closed 404 after the wipe, got ${wipedRead.status}`);
    ok('wipe: bucket emptied through the S3 API and the application fails closed (404, never partial plaintext)');

    // 4. RESTORE the backed-up objects through the S3 API.
    for (const object of backup) {
      await s3.send(
        new PutObjectCommand({
          Bucket: S3_BUCKET,
          Key: object.key,
          Body: readFileSync(object.file),
        }),
      );
    }
    const afterRestore = await s3.send(new ListObjectsV2Command({Bucket: S3_BUCKET}));
    assert((afterRestore.Contents ?? []).length === backup.length, 'the restore did not put every object back');

    // 5. The application serves the asset again, byte-identical.
    const restored = await fetch(`${RESTORE_API}/api/documents/${documentId}/assets/${assetId}`, {headers: apiHeaders()});
    assert(restored.ok, `restored asset read failed: ${restored.status}`);
    const restoredBytes = Buffer.from(await restored.arrayBuffer());
    assert(
      sha256(restoredBytes) === baselineSha,
      `restored bytes differ: sha256 ${sha256(restoredBytes).slice(0, 12)}… vs baseline ${baselineSha.slice(0, 12)}…`,
    );
    ok(`restore: the application serves the asset again, byte-identical (sha256 ${baselineSha.slice(0, 12)}…)`);
    ok(`s3-restore: PASS (${passed} checks)`);
  } finally {
    if (stackUp) {
      try {
        await composeInherit(['down', '-v', '--remove-orphans']);
      } catch {
        // Best effort: never mask the drill result with a teardown failure.
      }
    }
    issuer?.cleanup();
  }
}

main().catch((error) => {
  console.error(`s3 asset-restore drill failed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
