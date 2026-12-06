import {spawn} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

// Translation checks below expect the deterministic mock provider. Start the
// API server with TRANSLATION_PROVIDER=mock (the default when no
// TRANSLATION_API_URL is configured) before running this script; otherwise the
// `[ar] ` prefix assertions fail.
const API_URL = process.env.COLLAB_API_URL ?? 'http://localhost:3000';
const child = spawn(process.execPath, ['packages/mcp/dist/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    COLLAB_API_URL: API_URL,
    COLLAB_BUCKET: process.env.COLLAB_BUCKET ?? 'default',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.on('data', (data) => process.stderr.write(data));

const rl = readline.createInterface({input: child.stdout});
const pending = new Map();
rl.on('line', (line) => {
  try {
    const message = JSON.parse(line);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  } catch {
    console.error('Non-JSON stdout:', line);
  }
});

function request(id, method, params) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout: ${method}`)), 15000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id, method, params})}\n`);
  });
}

function tool(id, name, args) {
  return request(id, 'tools/call', {name, arguments: args});
}

function text(result) {
  return result.result.content[0].text;
}

function json(result) {
  const raw = text(result);
  const marker = raw.lastIndexOf('JSON:\n');
  if (marker === -1) {
    throw new Error(`Response did not include a JSON payload: ${raw}`);
  }
  return JSON.parse(raw.slice(marker + 'JSON:\n'.length));
}

let flowdocDir;

try {
  await request(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: {name: 'lexical-collab-smoke', version: '1.0.0'},
  });
  child.stdin.write(
    `${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`,
  );

  const tools = await request(2, 'tools/list', {});
  if (tools.result.tools.length !== 27) {
    throw new Error(`Expected 27 tools, got ${tools.result.tools.length}`);
  }
  console.log('tools/list: 27 tools ok');

  const buckets = await tool(15, 'list_buckets', {});
  if (!text(buckets).includes('default')) {
    throw new Error(`list_buckets did not include default: ${text(buckets)}`);
  }
  console.log('list_buckets: ok');

  const created = await tool(3, 'create_document', {title: 'MCP smoke'});
  const documentId = text(created).match(/id: ([0-9a-f-]{36})/)?.[1];
  if (!documentId) {
    throw new Error(`Could not parse created document id: ${text(created)}`);
  }
  console.log('create_document:', documentId);

  const inserted = await tool(4, 'insert_blocks', {
    documentId,
    markdown: '# From MCP\n\nAgents can write here.',
  });
  console.log('insert_blocks:', text(inserted).split('\n')[0]);

  const listed = await tool(5, 'list_blocks', {documentId});
  const blocks = JSON.parse(text(listed).split('JSON:\n')[1]);
  const heading = blocks.find((block) => block.type === 'heading');
  if (!heading) {
    throw new Error('Heading block was not created');
  }
  console.log('list_blocks: heading', heading.id);

  const readBlock = await tool(6, 'read_block', {
    documentId,
    blockId: heading.id,
  });
  if (!text(readBlock).includes('# From MCP')) {
    throw new Error(`read_block did not preserve heading syntax: ${text(readBlock)}`);
  }
  console.log('read_block: heading syntax ok');

  await tool(7, 'replace_block', {
    documentId,
    blockId: heading.id,
    markdown: '## Updated by MCP',
  });
  const markdown = await tool(8, 'read_document', {documentId});
  if (!text(markdown).includes('## Updated by MCP')) {
    throw new Error('replace_block did not update the document');
  }
  console.log('replace_block: ok');

  await tool(9, 'delete_block', {documentId, blockId: heading.id});
  const afterDelete = await tool(10, 'list_blocks', {documentId});
  if (afterDelete.result.content[0].text.includes(heading.id)) {
    throw new Error('delete_block did not remove the block');
  }
  console.log('delete_block: ok');

  const missing = await tool(11, 'get_translation', {
    documentId,
    language: 'fr',
  });
  if (json(missing) !== null || !text(missing).includes('No translation')) {
    throw new Error(
      `get_translation should report a missing snapshot without throwing: ${text(missing)}`,
    );
  }
  console.log('get_translation: missing snapshot is clear: ok');

  const translated = await tool(12, 'translate_document', {
    documentId,
    language: 'ar',
  });
  const snapshot = json(translated);
  if (snapshot.documentId !== documentId || snapshot.language !== 'ar') {
    throw new Error(
      `translate_document returned the wrong snapshot: ${JSON.stringify(snapshot)}`,
    );
  }
  if (snapshot.provider !== 'mock') {
    throw new Error(
      `Expected the mock translation provider (start the API server with TRANSLATION_PROVIDER=mock); got "${snapshot.provider}"`,
    );
  }
  if (snapshot.segments.length === 0) {
    throw new Error('translate_document returned no segments');
  }
  if (
    !snapshot.segments.every((segment) => segment.markdown.includes('[ar] '))
  ) {
    throw new Error(
      'translate_document did not prefix every segment with "[ar] " (start the API server with TRANSLATION_PROVIDER=mock)',
    );
  }
  console.log('translate_document: mock [ar] prefix ok');

  const listedTranslations = json(
    await tool(13, 'list_translations', {documentId}),
  );
  if (
    !Array.isArray(listedTranslations) ||
    !listedTranslations.some((translation) => translation.language === 'ar')
  ) {
    throw new Error(
      `list_translations did not include "ar": ${JSON.stringify(listedTranslations)}`,
    );
  }
  console.log('list_translations: includes ar: ok');

  const fetchedTranslation = json(
    await tool(14, 'get_translation', {documentId, language: 'ar'}),
  );
  if (JSON.stringify(fetchedTranslation) !== JSON.stringify(snapshot)) {
    throw new Error(
      'get_translation did not return the snapshot from translate_document',
    );
  }
  console.log('get_translation: cached snapshot matches translate: ok');

  // FlowDoc round trip: export the document to a temp file, then import that
  // archive back as a new document. The temp directory is 0700 (mkdtemp), the
  // archive 0600 (written by the tool), and both are deleted after use.
  flowdocDir = await mkdtemp(path.join(os.tmpdir(), 'mcp-smoke-flowdoc-'));
  const exportPath = path.join(flowdocDir, 'roundtrip.flowdoc');
  const exported = await tool(16, 'export_flowdoc', {
    documentId,
    outputPath: exportPath,
  });
  const exportSummary = text(exported);
  if (!exportSummary.includes(`path: ${exportPath}`)) {
    throw new Error(`export_flowdoc did not name the output: ${exportSummary}`);
  }
  if (
    !exportSummary.includes('sha256: ') ||
    !exportSummary.includes('assets: ') ||
    !exportSummary.includes('profile: archive')
  ) {
    throw new Error(`export_flowdoc summary was incomplete: ${exportSummary}`);
  }
  console.log('export_flowdoc: ok');

  const imported = await tool(17, 'import_flowdoc', {
    filePath: exportPath,
    bucket: process.env.COLLAB_BUCKET ?? 'default',
    key: 'mcp-smoke/roundtrip',
    title: 'MCP smoke round trip',
  });
  const importSummary = text(imported);
  const importedId = importSummary.match(/id: ([0-9a-f-]{36})/)?.[1];
  if (!importedId) {
    throw new Error(`import_flowdoc returned no document id: ${importSummary}`);
  }
  if (importedId === documentId) {
    throw new Error(
      `import_flowdoc must create a new document, got the same id ${importedId}`,
    );
  }
  if (!importSummary.includes('address: ')) {
    throw new Error(`import_flowdoc returned no address: ${importSummary}`);
  }
  console.log('import_flowdoc:', importedId);

  for (const id of [documentId, importedId]) {
    const cleanup = await fetch(`${API_URL}/api/documents/${id}`, {
      method: 'DELETE',
    });
    if (!cleanup.ok) {
      throw new Error(`Cleanup failed for ${id}: ${cleanup.status}`);
    }
  }
  console.log('cleanup: ok');
} finally {
  if (flowdocDir !== undefined) {
    await rm(flowdocDir, {recursive: true, force: true}).catch(() => {});
  }
  child.kill();
}
