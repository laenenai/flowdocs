// Gate corpus contract: `scripts/pdf-corpus/generate.mjs` must produce a
// provenance-recorded set of synthetic PDFs under test-fixtures/generated/
// (gitignored, like the wasm build artifacts). These tests fail with a
// pointer to the generator when the corpus is missing.
//
// Every fixture is synthetic — authored by the generator itself — so the
// corpus never contains customer, personal, or third-party data.
import {existsSync, readFileSync, statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect, test} from 'vitest';
import {loadFacade} from '../test-helpers/load-facade.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const provenancePath = resolve(repoRoot, 'scripts/pdf-corpus/provenance.json');
const generatedDir = resolve(repoRoot, 'packages/pdfium-wasm/test-fixtures/generated');
const FIXTURE_LIMIT_BYTES = 15 * 1024 * 1024;

// Reads the generator's provenance record, failing with instructions when
// the corpus has not been generated yet.
function readProvenance() {
  if (!existsSync(provenancePath)) {
    throw new Error(
      `missing ${provenancePath}: generate the corpus first with\n  node scripts/pdf-corpus/generate.mjs`,
    );
  }
  return JSON.parse(readFileSync(provenancePath, 'utf8'));
}

function fixture(name) {
  return resolve(generatedDir, name);
}

test('generates the gate corpus with provenance', () => {
  const provenance = readProvenance();
  expect(provenance.fixtures.length).toBeGreaterThanOrEqual(30);
  const ids = new Set();
  for (const f of provenance.fixtures) {
    const path = resolve(repoRoot, f.path);
    expect(existsSync(path), `${f.id}: ${f.path}`).toBe(true);
    expect(f.sha256, `${f.id}: sha256 must be lowercase hex`).toMatch(/^[0-9a-f]{64}$/);
    expect(f.source, `${f.id}: source`).toBeTruthy();
    expect(f.license, `${f.id}: license`).toBeTruthy();
    expect(f.id, `${f.id}: id`).toBeTruthy();
    expect(f.notes, `${f.id}: notes`).toBeTruthy();
    expect(ids.has(f.id), `${f.id}: duplicate id`).toBe(false);
    ids.add(f.id);

    // The recorded digest must be the digest of the artifact on disk, so
    // provenance stays meaningful whenever the corpus is regenerated.
    expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(f.sha256);

    // No fixture may exceed the 15 MiB gate cap (plan ruling R4 keeps the
    // cap fixed; generators must minimize content instead).
    expect(statSync(path).size, `${f.id}: exceeds 15 MiB`).toBeLessThan(FIXTURE_LIMIT_BYTES);
  }
});

test('covers the required gate categories', () => {
  const {fixtures} = readProvenance();
  const id = (name) => expect(fixtures.some((f) => f.id === name), `missing fixture ${name}`).toBe(true);
  id('text-500-pages');
  id('text-cjk');
  id('text-arabic');
  id('text-hebrew');
  id('rotated-cropbox');
  expect(fixtures.filter((f) => /malformed|truncated/.test(f.id)).length).toBeGreaterThanOrEqual(2);
  expect(fixtures.filter((f) => /fake-scan/.test(f.id)).length).toBeGreaterThanOrEqual(2);
  expect(fixtures.some((f) => /deck/.test(f.id) && f.source.includes('soffice'))).toBe(true);
  expect(fixtures.some((f) => /spreadsheet/.test(f.id) && f.source.includes('soffice'))).toBe(true);
});

test('reports 500 pages in the long-document fixture', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync(fixture('text-500-pages.pdf')));
  try {
    expect(doc.page_count()).toBe(500);
  } finally {
    doc.free();
  }
});

test('reports page boxes and rotation for a rotated CropBox page', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync(fixture('rotated-cropbox.pdf')));
  try {
    const info = doc.page_info(0);
    expect(info.rotation).toBe(90);
    expect(info.crop_box).not.toEqual(info.media_box);
    expect(() => doc.render_tile(0, info.crop_box, 1.0, info.rotation)).not.toThrow();
  } finally {
    doc.free();
  }
});

test('keeps malformed and truncated inputs inside the typed-error boundary', async () => {
  const facade = await loadFacade();
  for (const name of ['malformed-broken-xref.pdf', 'truncated-stream.pdf']) {
    const bytes = readFileSync(fixture(name));
    // A damaged file must never escape the facade as an untyped crash:
    // PDFium either repairs it (document opens) or rejects it with the
    // typed OpenFailed error.
    try {
      facade.open_document(bytes).free();
    } catch (error) {
      expect(error, `${name} must fail with a typed facade error`).toBeInstanceOf(Error);
      expect(error.message, `${name} must fail with OpenFailed`).toMatch(/^OpenFailed: /);
    }
  }
});
