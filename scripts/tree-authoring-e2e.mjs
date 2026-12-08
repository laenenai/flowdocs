#!/usr/bin/env node
/** Real Docker + Playwright proof for accessible, canonical-grant tree authoring. */
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {chromium} from 'playwright';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT_BASE = Number(process.env.TREE_AUTHORING_PORT_BASE ?? 44_000);
const API_PORT = PORT_BASE + 1;
const COLLAB_PORT = PORT_BASE + 100;
const DB_PORT = PORT_BASE + 110;
const REDIS_PORT = PORT_BASE + 111;
const PORT_FILE = path.join(ROOT, '.superpowers', `tree-authoring-ports-${PORT_BASE}.yml`);
const COMPOSE = ['compose', '-p', 'flowdoc-tree-authoring-e2e', '-f', 'docker-compose.multi.yml', '-f', PORT_FILE];
const API = `http://127.0.0.1:${API_PORT}`;
const WEB = 'http://127.0.0.1:5173';
const OWNER_ACL = {owner: ['read', 'comment', 'edit', 'review', 'manage_tree']};
const EDITOR_ACL = {...OWNER_ACL, editor: ['read', 'comment', 'edit'], viewer: ['read']};
const EXTERNAL_INFRA = process.env.TREE_AUTHORING_EXTERNAL === '1';
const RUN_ID = randomUUID().slice(0, 8);
const tokens = new Set();
const children = new Set();
let serverProcess;
let closing = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function log(line) { console.log(line); }
function assert(condition, message) { if (!condition) throw new Error(message); }
function redact(value) {
  let text = String(value);
  for (const token of tokens) text = text.replaceAll(token, '[redacted]');
  return text;
}
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env: {...process.env, ...options.env},
      stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', options.silent ? 'ignore' : 'inherit', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    if (options.capture) child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (!options.capture && !options.silent) process.stderr.write(redact(chunk.toString()));
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve(options.capture ? stdout : undefined);
      else reject(new Error(redact(`${command} ${args.join(' ')} failed (${signal ?? code})\n${stderr}`)));
    });
  });
}
function compose(args, options) { return run('docker', [...COMPOSE, ...args], options); }
let dbClient;
async function sql(statement) {
  try {
    if (EXTERNAL_INFRA) {
      if (dbClient === undefined) {
        const {Client} = await import('pg');
        dbClient = new Client({connectionString: process.env.TEST_DATABASE_URL});
        await dbClient.connect();
      }
      return await dbClient.query(statement);
    }
    return await compose(['exec', '-T', 'db', 'psql', '-U', 'lexical', '-d', 'lexical', '-v', 'ON_ERROR_STOP=1', '-c', statement], {capture: true});
  } catch {
    // SQL contains fixture labels/provenance; never put it in proof logs.
    throw new Error('Tree authoring fixture database statement failed');
  }
}
function literal(value) { return `'${String(value).replaceAll("'", "''")}'`; }
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}
function hash(manifest) { return createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex'); }
async function response(pathname, options = {}) {
  const result = await fetch(`${API}${pathname}`, {
    ...options,
    headers: {'x-forwarded-for': `${RUN_ID}-${randomUUID()}`, ...options.headers},
  });
  const text = await result.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return {status: result.status, ok: result.ok, body};
}
async function api(pathname, options = {}) {
  const result = await response(pathname, options);
  assert(result.ok, `${options.method ?? 'GET'} ${pathname} -> ${result.status}: ${JSON.stringify(result.body)}`);
  if (pathname === '/api/dev/token' && typeof result.body?.token === 'string') tokens.add(result.body.token);
  return result.body;
}
function json(options = {}) {
  return {...options, headers: {'content-type': 'application/json', ...options.headers}};
}
function auth(token) { return {authorization: `Bearer ${token}`}; }
async function createDocument(title) {
  return api('/api/documents', json({method: 'POST', body: JSON.stringify({title: `${title} ${RUN_ID}`})}));
}
async function devToken({treeId, role = 'owner', documentRole = role, documentId, binding, bindings}) {
  const treeGrants = (bindings ?? [binding ?? {}]).map((entry) => ({
    treeId, bucket: 'default', prefix: '', role, ...entry,
  }));
  const body = await api('/api/dev/token', json({
    method: 'POST',
    body: JSON.stringify({documentId: documentId ?? treeId, role: documentRole, name: 'Tree browser proof', treeGrants}),
  }));
  tokens.add(body.token);
  return body.token;
}
async function ownerToken(treeId, documentId) { return devToken({treeId, documentId, role: 'owner'}); }
async function currentTree(treeId, token) {
  return api(`/api/documents/${treeId}/tree`, {headers: auth(token)});
}
async function waitFor(label, read, predicate = Boolean, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  let error;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch (cause) { error = cause; }
    await sleep(150);
  }
  throw new Error(`${label} timed out${error ? `: ${String(error).slice(0, 300)}` : ''}`);
}
function startServer() {
  const child = spawn('npm', ['run', 'start', '-w', '@lexical-collab/server'], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      AUTH_MODE: 'dev',
      AUTO_MIGRATE: 'true',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? `postgres://lexical:lexical@127.0.0.1:${DB_PORT}/lexical`,
      REDIS_URL: process.env.TREE_AUTHORING_REDIS_URL ?? `redis://127.0.0.1:${REDIS_PORT}`,
      ENCRYPTION_PROVIDER: 'local',
      ENCRYPTION_DEV_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      STORAGE_PROVIDER: 'local',
      API_PORT: String(API_PORT),
      COLLAB_PORT: String(COLLAB_PORT),
      WS_HEALTH_PORT: String(PORT_BASE + 101),
      CORS_ORIGIN: WEB,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  const forward = (chunk) => {
    for (const line of redact(chunk.toString()).split(/\r?\n/)) if (line) log(`[server] ${line}`);
  };
  child.stdout.on('data', forward);
  child.stderr.on('data', forward);
  return child;
}

function startWeb() {
  const child = spawn('npm', ['run', 'dev', '-w', '@lexical-collab/web', '--', '--host', '127.0.0.1'], {
    cwd: ROOT,
    env: {
      ...process.env,
      WEB_PORT: '5173',
      VITE_API_PROXY_TARGET: API,
      VITE_COLLAB_URL: `ws://127.0.0.1:${COLLAB_PORT}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  const forward = (chunk) => {
    for (const line of redact(chunk.toString()).split(/\r?\n/)) if (line) log(`[web] ${line}`);
  };
  child.stdout.on('data', forward);
  child.stderr.on('data', forward);
  return child;
}

async function stopChild(child, signal = 'SIGTERM') {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
  await Promise.race([exited, sleep(3_000)]);
  if (child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    await Promise.race([exited, sleep(1_000)]);
  }
}

function manifest(id = 'test/tree-browser-authoring') {
  const placement = (key, label, extra = {}) => {
    const {authoring, ...rest} = extra;
    return {
      key, type: 'document', label: {en: label}, acl: EDITOR_ACL, children: [],
      ...rest,
      authoring: {
        ...(authoring?.presence === 'required' ? {} : {initial: 'included'}),
        ...authoring,
      },
    };
  };
  return {
    schema: 3, kind: 'tree', id, version: '1.0.0', defaultLocale: 'en', label: {en: 'Browser authoring'},
    acl: {
      owner: {label: {en: 'Owner'}, capabilities: OWNER_ACL.owner},
      editor: {label: {en: 'Editor'}, capabilities: EDITOR_ACL.editor},
      viewer: {label: {en: 'Viewer'}, capabilities: EDITOR_ACL.viewer},
    },
    authoring: {presence: 'optional', removal: 'subtree', addChildren: 'any', minChildren: 0, maxChildren: null, renamable: true, movable: {reorder: true, reparent: true}},
    sectionTypes: {document: {label: {en: 'Section'}, content: {kind: 'document'}}},
    tree: {root: {
      key: 'root', type: 'document', label: {en: 'Root'},
      authoring: {presence: 'required', removal: 'forbid', addChildren: 'any', minChildren: 0, maxChildren: null, renamable: true, movable: {reorder: false, reparent: false}},
      children: [
        placement('visible', '<img src=x onerror=alert(1)> Visible'),
        placement('second', 'Second'),
        placement('remove-parent', 'Remove parent', {children: [placement('remove-child', 'Remove child')]}),
        placement('promote-parent', 'Promote parent', {authoring: {removal: 'promote'}, children: [placement('promote-child', 'Promote child')]}),
        placement('locked', 'Locked', {authoring: {presence: 'required', removal: 'forbid', renamable: false, addChildren: 'none'}}),
        placement('hidden', 'Hidden secret', {authoring: {presence: 'required'}, acl: OWNER_ACL}),
      ],
    }},
  };
}

async function insertTemplate(value) {
  await sql(`INSERT INTO templates (template_id,version,scope,bucket,status,label,manifest,manifest_hash,schema_version,published_at)
    VALUES (${literal(value.id)},'1.0.0','deployment',NULL,'published',${literal(JSON.stringify(value.label))}::jsonb,
    ${literal(JSON.stringify(value))}::jsonb,${literal(hash(value))},3,now()) ON CONFLICT (template_id,version) DO UPDATE
    SET manifest=EXCLUDED.manifest,manifest_hash=EXCLUDED.manifest_hash,label=EXCLUDED.label`);
}

async function seedBrowserTree() {
  const value = manifest();
  await insertTemplate(value);
  const tree = await createDocument('Browser tree');
  const nodes = [
    {key: 'root', label: 'Root', parent: null, position: 0},
    {key: 'visible', label: '<img src=x onerror=alert(1)> Visible', parent: 'root', position: 0},
    {key: 'second', label: 'Second', parent: 'root', position: 1},
    {key: 'remove-parent', label: 'Remove parent', parent: 'root', position: 2},
    {key: 'remove-child', label: 'Remove child', parent: 'remove-parent', position: 0},
    {key: 'promote-parent', label: 'Promote parent', parent: 'root', position: 3},
    {key: 'promote-child', label: 'Promote child', parent: 'promote-parent', position: 0},
    {key: 'locked', label: 'Locked', parent: 'root', position: 4},
    {key: 'hidden', label: 'Hidden secret', parent: 'root', position: 5},
  ];
  const documents = {};
  for (const node of nodes) documents[node.key] = await createDocument('Section');
  const byKey = Object.fromEntries(nodes.map((node, index) => [node.key, {...node, id: index === 0 ? randomUUID() : randomUUID()}]));
  const contentInserts = nodes.map((node) => `(${literal(documents[node.key].id)},${literal(tree.id)})`).join(',');
  const nodeInserts = nodes.map((node) => {
    const current = byKey[node.key];
    const parent = current.parent === null ? null : byKey[current.parent].id;
    return `(${literal(current.id)},${literal(tree.id)},${parent === null ? 'NULL' : literal(parent)},${current.position},'section',${literal(current.label)},
      ${literal(documents[current.key].id)},'{"kind":"document","template":null}'::jsonb,${literal(current.key)},'document', '{}')`;
  }).join(',');
  await sql(`INSERT INTO document_trees (document_id,tree_version,template_id,template_version,template_manifest_hash,migration_state)
    VALUES (${literal(tree.id)},1,${literal(value.id)},'1.0.0',${literal(hash(value))},'complete');
    INSERT INTO document_tree_content (content_document_id,tree_document_id) VALUES ${contentInserts};
    INSERT INTO document_nodes (id,document_id,parent_id,position,kind,label,content_document_id,content,placement_key,section_type_key,acl)
    VALUES ${nodeInserts};`);
  return {id: tree.id, count: nodes.length, nodes: byKey, documents, manifest: value};
}

async function seedWideTree() {
  const value = manifest('test/tree-browser-wide');
  value.tree.root.children = [];
  // Only root/required static placements are used in this fixture; repeatable
  // children complete the 128-node owner graph without extra policy branches.
  await insertTemplate(value);
  const tree = await createDocument('Wide browser tree');
  const rootDocument = await createDocument('Wide root');
  const rootId = randomUUID();
  const content = [];
  const rows = [];
  for (let index = 0; index < 127; index += 1) {
    const id = randomUUID();
    const documentId = randomUUID();
    const key = index === 0 ? 'visible' : `wide-${index}`;
    content.push(`(${literal(documentId)},${literal(tree.id)})`);
    rows.push(`(${literal(id)},${literal(tree.id)},${literal(rootId)},${index},'section',${literal(`Row ${index}`)},${literal(documentId)},'{"kind":"document","template":null}'::jsonb,NULL,'document','{}')`);
  }
  const values = content.map((entry) => entry.match(/'([0-9a-f-]{36})'/)[1]);
  await sql(`INSERT INTO documents (id,bucket,key,title) VALUES ${values.map((documentId, index) =>
    `(${literal(documentId)},'default',${literal(`.flowdoc-tree/${tree.id}/wide-${index}`)},'Section')`).join(',')};
    INSERT INTO document_trees (document_id,tree_version,template_id,template_version,template_manifest_hash,migration_state)
    VALUES (${literal(tree.id)},1,${literal(value.id)},'1.0.0',${literal(hash(value))},'complete');
    INSERT INTO document_tree_content (content_document_id,tree_document_id) VALUES (${literal(rootDocument.id)},${literal(tree.id)}),${content.join(',')};
    INSERT INTO document_nodes (id,document_id,parent_id,position,kind,label,content_document_id,content,placement_key,section_type_key,acl) VALUES
    (${literal(rootId)},${literal(tree.id)},NULL,0,'section','Wide root',${literal(rootDocument.id)},'{"kind":"document","template":null}'::jsonb,'root','document','{}'),${rows.join(',')};`);
  return {id: tree.id, rootId, rootDocument};
}

async function mutation(treeId, token, method, suffix, version, body) {
  return response(`/api/documents/${treeId}${suffix}`, json({
    method,
    headers: {...auth(token), ...(version === undefined ? {} : {'if-match': `"tree-${version}"`})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  }));
}

async function ownerFlow(browser, fixture) {
  const context = await browser.newContext({extraHTTPHeaders: {'x-forwarded-for': RUN_ID}});
  const page = await context.newPage();
  page.on('response', (result) => {
    const pathname = new URL(result.url()).pathname;
    if (pathname.includes('/tree/move') || pathname.includes('/tree/nodes')) {
      log(`[browser] ${result.request().method()} ${pathname.endsWith('/tree/move') ? 'move' : 'node'} HTTP ${result.status()}`);
      if (!result.ok()) void result.json().then((body) => log(`[browser] closed error ${String(body?.code ?? 'unknown')}`)).catch(() => undefined);
    }
  });
  const ownerProofToken = await ownerToken(fixture.id);
  page.setDefaultTimeout(15_000);
  await page.goto(`${WEB}/tree/${fixture.id}`);
  await waitFor('owner outline', () => page.locator('[data-node-id]').count(), (count) => count === fixture.count);
  assert(await page.getByText('<img src=x onerror=alert(1)> Visible', {exact: true}).count() === 1, 'hostile label was not rendered as text');
  assert(await page.locator('img[onerror]').count() === 0, 'hostile label became live HTML');
  assert(await page.getByRole('button', {name: 'Rename Locked'}).count() === 0, 'restricted rename was offered');
  assert(await page.getByRole('button', {name: 'Delete Locked'}).isDisabled(), 'restricted delete was enabled');
  assert(await page.getByText('Required by this template.').count() > 0, 'restricted reason was hidden');

  await page.getByRole('combobox', {name: 'Add child to Root'}).selectOption('0');
  await waitFor('document add', () => page.locator('.tree-spike-section h2').textContent(), (label) => label === 'Section');
  await page.getByRole('button', {name: 'Rename Section'}).click();
  await page.getByRole('textbox', {name: 'New label for Section'}).fill('Renamed in browser');
  await page.getByRole('textbox', {name: 'New label for Section'}).press('Enter');
  await waitFor('inline rename', () => page.getByRole('button', {name: 'Rename Renamed in browser'}).count(), (count) => count === 1);
  await page.getByRole('combobox', {name: 'Add sibling to Renamed in browser'}).selectOption('after:0');
  await waitFor('sibling add', () => page.locator('[data-node-id]').count(), (count) => count === fixture.count + 2);
  await page.getByRole('button', {name: 'Rename Section'}).click();
  await page.getByRole('textbox', {name: 'New label for Section'}).fill('Discard');
  await page.getByRole('textbox', {name: 'New label for Section'}).press('Escape');
  assert(await page.getByRole('button', {name: 'Rename Section'}).count() === 1, 'Escape committed a rename');

  const renamed = page.locator('[data-node-id]').filter({
    has: page.getByRole('button', {name: 'Renamed in browser', exact: true}),
  });
  // Residual: Playwright native dragTo emits no drop on this Chromium setup.
  // Exercise the real browser handlers across committed drag state instead;
  // the command still traverses HTTP policy checks and Postgres.
  const dropTarget = await page.locator(`[data-node-id="${fixture.nodes.second.id}"]`).elementHandle();
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
  await renamed.locator('.tree-outline-drag').evaluate((handle, transfer) => {
    handle.dispatchEvent(new DragEvent('dragstart', {bubbles: true, dataTransfer: transfer}));
  }, dataTransfer);
  await page.waitForTimeout(100);
  await dropTarget.evaluate((target, transfer) => {
    target.dispatchEvent(new DragEvent('dragover', {bubbles: true, cancelable: true, dataTransfer: transfer}));
    target.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: transfer}));
  }, dataTransfer);
  const dragged = await waitFor('drag move', async () => currentTree(fixture.id, ownerProofToken), (tree) => tree.nodes.some((node) => node.label === 'Renamed in browser' && node.parentId === fixture.nodes.second.id));
  await waitFor('drag UI version', () => page.locator('.tree-spike-version').textContent(), (text) => text === `tree v${dragged.treeVersion}`);
  await page.getByRole('combobox', {name: 'Move Renamed in browser'}).selectOption('outdent');
  const keyboardMoved = await waitFor('keyboard move parity', async () => currentTree(fixture.id, ownerProofToken), (tree) => tree.nodes.some((node) => node.label === 'Renamed in browser' && node.parentId === fixture.nodes.root.id));
  await waitFor('keyboard UI version', () => page.locator('.tree-spike-version').textContent(), (text) => text === `tree v${keyboardMoved.treeVersion}`);

  await page.getByRole('button', {name: 'Delete Remove parent'}).click();
  assert((await page.getByRole('dialog').textContent()).includes('1 descendant'), 'subtree confirmation count is wrong');
  assert((await page.getByRole('dialog').textContent()).includes('90 days'), 'finite retention copy is missing');
  await page.getByRole('button', {name: 'Remove section'}).click();
  await waitFor('subtree delete', () => page.locator(`[data-node-id="${fixture.nodes['remove-parent'].id}"]`).count(), (count) => count === 0);
  await page.getByRole('button', {name: 'Delete Promote parent'}).click();
  assert((await page.getByRole('dialog').textContent()).includes('1 direct child'), 'promote confirmation count is wrong');
  await page.getByRole('button', {name: 'Remove section'}).click();
  await waitFor('promote delete', () => page.locator(`[data-node-id="${fixture.nodes['promote-parent'].id}"]`).count(), (count) => count === 0);
  assert(await page.locator(`[data-node-id="${fixture.nodes['promote-child'].id}"]`).count() === 1, 'promoted child was removed');

  await page.getByRole('button', {name: 'History'}).click();
  await page.getByRole('button', {name: /Version 1/}).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', {name: 'Restore this version'}).click();
  await waitFor('history restore', () => page.locator(`[data-node-id="${fixture.nodes['remove-parent'].id}"]`).count(), (count) => count === 1);
  await page.getByRole('button', {name: 'Close structure history'}).click();
  log('PASS owner add/rename/drag/keyboard/remove/restore, restrictions, hostile text');
  return {context, page, ownerProofToken};
}

async function staleWriteProof(page, fixture, ownerProofToken) {
  const second = fixture.nodes.second;
  await page.getByRole('button', {name: 'Rename Second'}).click();
  const input = page.getByRole('textbox', {name: 'New label for Second'});
  await input.fill('Stale browser overwrite');
  const before = await currentTree(fixture.id, ownerProofToken);
  const concurrent = await mutation(fixture.id, ownerProofToken, 'PATCH', `/tree/nodes/${second.id}`, before.treeVersion, {label: 'Concurrent server label'});
  assert(concurrent.status === 200, 'concurrent mutation fixture failed');
  await input.press('Enter');
  await waitFor('stale-write UI refresh', async () => ({
    copy: await page.locator('.tree-authoring-notice').allTextContents(),
    version: await page.locator('.tree-spike-version').textContent(),
  }), (state) => state.copy.some((text) => /stale write/i.test(text)) && state.version === `tree v${concurrent.body.treeVersion}`);
  const refreshed = await currentTree(fixture.id, ownerProofToken);
  assert(refreshed.nodes.find((node) => node.id === second.id)?.label === 'Concurrent server label', 'stale browser write replaced the concurrent label');
  await page.getByRole('button', {name: 'Rename Concurrent server label'}).click();
  const oversized = page.getByRole('textbox', {name: 'New label for Concurrent server label'});
  await oversized.fill('x'.repeat(257));
  await oversized.press('Enter');
  await waitFor('payload preflight copy', () => page.locator('.tree-authoring-notice').textContent(), (text) => /256 UTF-8 bytes/.test(text ?? ''));
  log('PASS stale write refresh, server value retention and payload-limit copy');
}

async function scopedProof(browser, fixture) {
  const visible = fixture.nodes.visible;
  const documentId = fixture.documents.visible.id;
  const projectionTokenBody = await api('/api/dev/token', json({method: 'POST', body: JSON.stringify({
    bucket: 'default', prefix: '', role: 'editor', name: 'Scoped projection proof',
    treeGrants: [{treeId: fixture.id, bucket: 'default', prefix: '', role: 'editor', nodeId: visible.id, documentId}],
  })}));
  const projectionHttp = await response(`/api/documents/${fixture.id}/tree`, {headers: auth(projectionTokenBody.token)});
  assert(projectionHttp.ok, `scoped projection HTTP ${projectionHttp.status}`);
  assert(projectionHttp.body.rootId === null && projectionHttp.body.nodes.length === 1, 'scoped projection included non-bound structure');
  const second = fixture.nodes.second;
  const secondDocumentId = fixture.documents.second.id;
  const page = await browser.newPage({extraHTTPHeaders: {'x-forwarded-for': `${RUN_ID}-scoped`}});
  const bindings = `${visible.id}:${documentId},${second.id}:${secondDocumentId}`;
  await page.goto(`${WEB}/tree/${fixture.id}?scoped=editor&bindings=${encodeURIComponent(bindings)}`);
  const scopedUi = await waitFor('scoped bound rows', async () => ({
    count: await page.locator('[data-node-id]').count(),
    alerts: await page.locator('[role="alert"]').allTextContents(),
  }), (state) => state.count === 2 || state.alerts.length > 0);
  assert(scopedUi.count === 2, `scoped UI did not show both bound rows: ${scopedUi.alerts.join(' ').slice(0, 240)}`);
  assert(await page.locator(`[data-node-id="${visible.id}"]`).count() === 1, 'bound row missing');
  assert(await page.locator(`[data-node-id="${second.id}"]`).count() === 1, 'second bound row missing');
  assert(await page.getByText('Hidden secret', {exact: true}).count() === 0, 'hidden row leaked');
  assert(await page.locator('.tree-spike-version').count() === 0, 'scoped global version leaked');
  assert(await page.getByRole('button', {name: 'History'}).count() === 0, 'scoped history leaked');
  assert(await page.getByRole('combobox', {name: /Add child/}).count() === 0, 'scoped authoring controls leaked');
  assert(await page.getByRole('button', {name: /Rename/}).count() === 0, 'scoped rename controls leaked');

  const liveOwnerToken = await ownerToken(fixture.id);
  const beforeLive = await currentTree(fixture.id, liveOwnerToken);
  const renamed = await mutation(fixture.id, liveOwnerToken, 'PATCH', `/tree/nodes/${visible.id}`, beforeLive.treeVersion, {label: 'Scoped live update'});
  assert(renamed.status === 200, 'owner live-update fixture mutation failed');
  await waitFor('recipient SSE live update', () => page.getByText('Scoped live update', {exact: true}).count(), (count) => count > 0);
  const beforeRemoval = await currentTree(fixture.id, liveOwnerToken);
  const removed = await mutation(fixture.id, liveOwnerToken, 'DELETE', `/tree/nodes/${second.id}`, beforeRemoval.treeVersion);
  assert(removed.status === 200, 'owner revoked-row fixture deletion failed');
  await waitFor('recipient SSE revoked-row drop', () => page.locator('[data-node-id]').count(), (count) => count === 1);
  assert(await page.locator(`[data-node-id="${second.id}"]`).count() === 0, 'revoked row remained visible');
  assert(await page.locator(`[data-node-id="${visible.id}"]`).count() === 1, 'binding refresh removed a sibling row');
  assert(await page.locator(`[data-node-id="${visible.id}"]`).textContent().then((text) => text?.includes('Scoped live update')), 'sibling binding lost the live rename');

  const token = await devToken({treeId: fixture.id, role: 'viewer', binding: {nodeId: visible.id, documentId}});
  const forged = await mutation(fixture.id, token, 'PATCH', `/tree/nodes/${visible.id}`, 1, {label: 'forged'});
  assert(forged.status === 403 && forged.body.code === 'TreeForbidden', 'scoped forged rename was not denied');
  const withAuthority = await mutation(fixture.id, token, 'POST', '/tree/nodes', 1, {parentId: fixture.nodes.root.id, sectionTypeKey: 'document', placementKey: null, position: 0, role: 'owner'});
  assert(withAuthority.status === 403 || withAuthority.status === 422, 'authority-bearing request did not fail closed');
  const contentOwner = await devToken({treeId: fixture.id, role: 'viewer', documentRole: 'owner', documentId, binding: {nodeId: visible.id, documentId}});
  const metadata = await response(`/api/documents/${documentId}`, {headers: auth(contentOwner)});
  assert(metadata.status === 200, 'independent content-document read scope was lost');
  const scopedOwnerToken = await ownerToken(fixture.id);
  const currentOwnerProjection = await currentTree(fixture.id, scopedOwnerToken);
  const contentOwnerTreeToken = await api('/api/dev/token', json({method: 'POST', body: JSON.stringify({
    bucket: 'default', prefix: '', role: 'owner', name: 'Content Owner / Tree Viewer',
    treeGrants: [{treeId: fixture.id, bucket: 'default', prefix: '', role: 'viewer', nodeId: visible.id, documentId}],
  })}));
  const ownerContainerViewer = await mutation(fixture.id, contentOwnerTreeToken.token, 'PATCH', `/tree/nodes/${visible.id}`, currentOwnerProjection.treeVersion, {label: 'container owner escalation'});
  assert(ownerContainerViewer.status === 403, `document ownership supplied tree structural authority or an unexpected status: ${ownerContainerViewer.status} ${String(ownerContainerViewer.body?.code ?? '')}`);
  log('PASS scoped live SSE, revoked-row drop, independent content scope and forged-request denials');
  await page.close();
}

async function migrationProof(browser) {
  const tree = await createDocument('Migration browser tree');
  const rootDocument = await createDocument('Migration root');
  const childDocument = await createDocument('Migration child');
  const rootId = randomUUID();
  const childId = randomUUID();
  await sql(`INSERT INTO document_trees (document_id,tree_version,template_id,template_version,template_manifest_hash,migration_state)
    SELECT ${literal(tree.id)},1,template_id,version,manifest_hash,'complete' FROM templates
    WHERE template_id='flowdoc/owner-only-migration-tree' AND version='1.0.0';
    INSERT INTO document_tree_content (content_document_id,tree_document_id) VALUES (${literal(rootDocument.id)},${literal(tree.id)}),(${literal(childDocument.id)},${literal(tree.id)});
    INSERT INTO document_nodes (id,document_id,parent_id,position,kind,label,content_document_id,content,placement_key,section_type_key,acl)
    VALUES (${literal(rootId)},${literal(tree.id)},NULL,0,'section','Migration root',${literal(rootDocument.id)},'{"kind":"document","template":null}'::jsonb,'root','document','{}'),
    (${literal(childId)},${literal(tree.id)},${literal(rootId)},0,'section','Migration child',${literal(childDocument.id)},'{"kind":"document","template":null}'::jsonb,NULL,'document','{}');`);
  const page = await browser.newPage({extraHTTPHeaders: {'x-forwarded-for': `${RUN_ID}-migration`}});
  await page.goto(`${WEB}/tree/${tree.id}`);
  await page.getByRole('button', {name: 'Review migration grants'}).click();
  await page.getByRole('button', {name: 'Preview exact diff'}).click();
  await waitFor('grant diff', () => page.getByRole('list', {name: 'Capability gains and losses'}).count(), (count) => count === 1);
  assert(await page.getByRole('button', {name: 'Approve migration grants'}).isDisabled(), 'affirmative review was optional');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', {name: 'Approve migration grants'}).click();
  await waitFor('grant approval', () => page.getByRole('dialog').count(), (count) => count === 0);
  const token = await ownerToken(tree.id);
  const approved = await currentTree(tree.id, token);
  assert(approved.template === undefined, 'unexpected template disclosure in ordinary tree snapshot');
  assert(approved.nodes.length === 2, 'grant approval changed the graph');
  log('PASS owner-only exact migration grant approval with mandatory review');
  return {page, tree, rootId, childId, childDocument, token};
}

async function migrationDenialProof(scenario) {
  const {page, tree, childId, token} = scenario;
  for (const [state, pattern] of [['pending', /30 seconds/i], ['unrepresentable', /service repair/i]]) {
    await sql(`UPDATE document_trees SET migration_state=${literal(state)} WHERE document_id=${literal(tree.id)}`);
    await page.getByRole('button', {name: 'Rename Migration child'}).click();
    const input = page.getByRole('textbox', {name: 'New label for Migration child'});
    await input.fill(`Denied ${state}`);
    await input.press('Enter');
    await waitFor(`${state} migration UI denial`, () => page.locator('.tree-authoring-notice').textContent(), (text) => pattern.test(text ?? ''));
    const forged = await mutation(tree.id, token, 'PATCH', `/tree/nodes/${childId}`, 1, {label: 'Forged migration mutation'});
    assert(forged.status === 503, `${state} migration forged mutation returned ${forged.status}`);
  }
  await sql(`UPDATE document_trees SET migration_state='complete' WHERE document_id=${literal(tree.id)}`);
  await page.reload();
  await waitFor('migration UI recovery', () => page.getByRole('button', {name: 'Rename Migration child'}).count(), (count) => count === 1);
  log('PASS pending/unrepresentable migration denial and explicit recovery');
}

async function expirationRestartProof(scenario) {
  const {page, tree} = scenario;
  const oldToken = await ownerToken(tree.id);
  let restarted = false;
  const recoveryResponses = [];
  page.on('response', (result) => {
    const pathname = new URL(result.url()).pathname;
    if (pathname === `/api/documents/${tree.id}/tree` || pathname === '/api/events') {
      recoveryResponses.push({pathname, status: result.status()});
      if (pathname === `/api/documents/${tree.id}/tree`) log(`[browser] expired-reconnect tree HTTP ${result.status()}`);
    }
  });
  await stopChild(serverProcess, 'SIGKILL');
  serverProcess = startServer();
  await waitFor('restarted API readiness', () => response('/api/ready'), (result) => result.ok, 45_000);
  restarted = true;
  const rejected = await response(`/api/documents/${tree.id}/tree`, {headers: auth(oldToken)});
  assert(rejected.status === 401, `old signing key remained valid after restart: ${rejected.status}`);
  await page.getByRole('button', {name: 'Rename Migration child'}).click();
  const expiredInput = page.getByRole('textbox', {name: 'New label for Migration child'});
  await expiredInput.fill('Rejected expired browser write');
  await expiredInput.press('Enter');
  await waitFor('expired-token UI recovery', () => recoveryResponses.some((entry) => restarted && entry.pathname === `/api/documents/${tree.id}/tree` && entry.status === 200), Boolean, 45_000).catch(async (error) => {
    const alerts = await page.locator('[role="alert"]').allTextContents();
    throw new Error(`Expired reconnect did not recover: ${alerts.join(' ').slice(0, 240)}`, {cause: error});
  });
  await page.getByRole('button', {name: 'Rename Migration child'}).click();
  const input = page.getByRole('textbox', {name: 'New label for Migration child'});
  await input.fill('Recovered after expiration');
  await input.press('Enter');
  await waitFor('post-expiry mutation', () => page.getByRole('button', {name: 'Rename Recovered after expiration'}).count(), (count) => count === 1);
  log('PASS expired signing key rejection and canonical browser reconnect/re-mint');
}

async function erasureNoRestoreProof(scenario) {
  const {page, tree, childDocument} = scenario;
  // Server restart deliberately invalidated every earlier token; use the new
  // dev signing key through the same canonical owner grant as the browser.
  const token = await ownerToken(tree.id);
  const body = {resourceKind: 'tree-content', resourceLocator: childDocument.id, idempotencyKey: randomUUID(), reasonCode: 'owner-request'};
  const nonOwner = await devToken({treeId: tree.id, role: 'viewer', binding: {nodeId: scenario.childId, documentId: childDocument.id}});
  const nonOwnerRequest = await response('/api/privacy/erasures', json({method: 'POST', headers: auth(nonOwner), body: JSON.stringify(body)}));
  assert(nonOwnerRequest.status === 403, 'non-owner erasure request was accepted');
  const created = await api('/api/privacy/erasures', json({method: 'POST', headers: auth(token), body: JSON.stringify(body)}));
  const selfApproval = await response(`/api/privacy/erasures/${created.erasureId}/approve`, json({method: 'POST', headers: auth(token), body: JSON.stringify({expectedRequestHash: created.requestHash})}));
  assert(selfApproval.status === 403, 'owner was allowed to self-approve erasure');
  const approved = await api(`/api/privacy/erasures/${created.erasureId}/approve`, json({method: 'POST', body: JSON.stringify({expectedRequestHash: created.requestHash})}));
  assert(typeof approved.receiptHash === 'string', 'independent erasure did not complete');
  await page.getByRole('button', {name: 'History'}).click();
  // Older activity snapshots referring to the shredded body may be gone; the
  // surviving migration version remains readable but can never be restored.
  await page.getByRole('button', {name: /Version 2/}).click();
  await waitFor('erased history detail', () => page.locator('.tree-history-content-erased').textContent(), (text) => /Content erased/.test(text ?? ''));
  assert(await page.getByRole('button', {name: 'Restore this version'}).count() === 0, 'erased version still offered restore');
  assert(await page.getByRole('link', {name: 'Open current content'}).count() === 0, 'erased version still linked content');
  const current = await currentTree(tree.id, token);
  const directRestore = await response(`/api/documents/${tree.id}/tree/restore`, json({method: 'POST', headers: {...auth(token), 'if-match': `"tree-${current.treeVersion}"`}, body: JSON.stringify({version: 2})}));
  assert(directRestore.status === 409 && directRestore.body.code === 'TreeRestoreContentErased', `erased direct restore was not denied: ${directRestore.status} ${String(directRestore.body?.code ?? '')}`);
  await page.getByRole('button', {name: 'Close structure history'}).click();
  log('PASS independent erasure, owner Content erased UI and no-restore enforcement');
  await page.context().close();
}

async function wideProof(browser, fixture) {
  const token = await ownerToken(fixture.id);
  const tree = await currentTree(fixture.id, token);
  assert(tree.nodes.length === 128, `wide tree API returned ${tree.nodes.length} nodes instead of 128`);
  const context = await browser.newContext({extraHTTPHeaders: {'x-forwarded-for': `${RUN_ID}-wide`}});
  const first = await context.newPage();
  const second = await context.newPage();
  await first.goto(`${WEB}/tree/${fixture.id}`);
  await second.goto(`${WEB}/tree/${fixture.id}`);
  const wideUi = await waitFor('128 rows in both tabs', async () => ({
    counts: [await first.locator('[data-node-id]').count(), await second.locator('[data-node-id]').count()],
    alerts: [...await first.locator('[role="alert"]').allTextContents(), ...await second.locator('[role="alert"]').allTextContents()],
  }), (state) => (state.counts[0] === 128 && state.counts[1] === 128) || state.alerts.length > 0);
  assert(wideUi.counts[0] === 128 && wideUi.counts[1] === 128, `wide UI did not render 128 rows: ${wideUi.alerts.join(' ').slice(0, 240)}`);
  const editorState = await waitFor('wide editor mount', async () => ({
    mounted: await first.locator('.lce-root').count(),
    alerts: await first.locator('[role="alert"], [role="status"]').allTextContents(),
  }), (state) => state.mounted > 0 || state.alerts.some((text) => /Could not|Too many|expired|unavailable|failed/i.test(text)));
  assert(editorState.mounted > 0, `wide editor did not mount: ${editorState.alerts.join(' ').slice(0, 300)}`);
  await first.evaluate(() => { window.__treeEditorOuter = document.querySelector('.lce-root'); });
  await first.locator('.tree-spike-outline').evaluate((element) => { element.scrollTop = 321; });
  const changed = await mutation(fixture.id, token, 'PATCH', `/tree/nodes/${fixture.rootId}`, tree.treeVersion, {label: 'Wide root changed'});
  assert(changed.status === 200, 'remote mutation for wide tree failed');
  await waitFor('two-tab refresh', async () => [
    await first.getByText('Wide root changed', {exact: true}).count(),
    await second.getByText('Wide root changed', {exact: true}).count(),
  ], (counts) => counts[0] > 0 && counts[1] > 0);
  assert(await first.evaluate(() => window.__treeEditorOuter === document.querySelector('.lce-root')), 'outer editor DOM remounted at 128 nodes');
  assert(await first.locator('.tree-spike-outline').evaluate((element) => element.scrollTop) === 321, 'scroll jumped at 128 nodes');
  log('PASS two-tab 128-node update with stable outer editor and scroll');
  await context.close();
}

async function main() {
  if (!EXTERNAL_INFRA) {
    await writeFile(PORT_FILE, `services:\n  db:\n    ports: !override\n      - "${DB_PORT}:5432"\n  redis:\n    ports: !override\n      - "${REDIS_PORT}:6379"\n`);
    await compose(['up', '-d', '--wait', 'db', 'redis']);
  }
  serverProcess = startServer();
  startWeb();
  await waitFor('API readiness', () => response('/api/ready'), (result) => result.ok, 90_000);
  await waitFor('web readiness', () => fetch(WEB), (result) => result.ok, 90_000);
  const browser = await chromium.launch({headless: true});
  try {
    const fixture = await seedBrowserTree();
    const owner = await ownerFlow(browser, fixture);
    await staleWriteProof(owner.page, fixture, owner.ownerProofToken);
    await scopedProof(browser, fixture);
    await owner.context.close();
    const migration = await migrationProof(browser);
    await migrationDenialProof(migration);
    await expirationRestartProof(migration);
    await erasureNoRestoreProof(migration);
    const wide = await seedWideTree();
    await wideProof(browser, wide);
    log('PASS tree authoring real browser proof complete');
  } finally {
    await browser.close();
  }
}

async function cleanup() {
  if (closing) return;
  closing = true;
  if (dbClient !== undefined) await dbClient.end().catch(() => undefined);
  await Promise.all([...children].map((child) => stopChild(child)));
  if (!EXTERNAL_INFRA && process.env.TREE_AUTHORING_KEEP !== '1') {
    await compose(['down', '-v', '--remove-orphans'], {silent: true}).catch(() => undefined);
  }
}

try {
  await main();
  await cleanup();
} catch (error) {
  console.error(redact(error?.stack ?? error));
  await cleanup();
  process.exitCode = 1;
}
