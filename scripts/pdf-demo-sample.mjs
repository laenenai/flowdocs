#!/usr/bin/env node
// Verifies that the standalone showcase uploads the exact synthetic corpus
// fixture whose source, license, generator, and digest are committed.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const PDF_SAMPLE_PATH = path.join(
  ROOT,
  'apps/flowdoc-app/web/public/showcase.pdf',
);
// PDFium exposes the sample's physical line wraps as CRLF characters. Keep
// those exact characters in the selection and clipboard contract.
export const PDF_SAMPLE_FIRST_PARAGRAPH =
  'This synthetic report exercises plain prose rendering: paragraphs that flow across lines, headings at\r\n' +
  'several levels, and mixed inline punctuation such as dashes — like this one — plus parentheses (rarely\r\n' +
  'nested (twice)) and ellipses… all of which the text extractor must preserve in reading order.';

// Chromium native selection across the viewer's absolutely positioned line
// spans includes a structural break before the first line. WebKit does not
// add that browser-generated separator. Assert each engine verbatim; PDF quote
// extraction uses the exact characters above without it in both engines.
export const PDF_SAMPLE_CHROMIUM_NATIVE_FIRST_PARAGRAPH = `\n${PDF_SAMPLE_FIRST_PARAGRAPH}`;

export function verifyPdfDemoSample() {
  const relativeSamplePath = path.relative(ROOT, PDF_SAMPLE_PATH);
  const provenancePath = path.join(ROOT, 'scripts/pdf-corpus/provenance.json');
  const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
  const fixture = provenance.fixtures?.find(({id}) => id === 'text-report-en');
  assert.ok(fixture, 'provenance must contain the text-report-en fixture');

  const bytes = fs.readFileSync(PDF_SAMPLE_PATH);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(
    sha256,
    fixture.sha256,
    `${relativeSamplePath} must be byte-identical to the committed corpus provenance`,
  );
  assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-', 'sample must be a PDF');
  assert.equal(provenance.generator, 'scripts/pdf-corpus/generate.mjs');
  assert.equal(fixture.license, 'MIT');
  assert.equal(
    fixture.source,
    'scripts/pdf-corpus/sources/text-report-en.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1)',
  );
  assert.equal(
    fixture.path,
    'packages/pdfium-wasm/test-fixtures/generated/text-report-en.pdf',
  );

  const sourcePath = path.join(ROOT, 'scripts/pdf-corpus/sources/text-report-en.html');
  const source = fs.readFileSync(sourcePath, 'utf8');
  for (const text of [
    'Quarterly system review',
    'This synthetic report exercises plain prose rendering:',
    'Prepared by scripts/pdf-corpus/generate.mjs. This document is synthetic.',
  ]) {
    assert.ok(source.includes(text), `committed sample source must contain ${JSON.stringify(text)}`);
  }

  const details = {
    path: relativeSamplePath,
    bytes: bytes.length,
    sha256,
    fixture: fixture.id,
    generator: provenance.generator,
    source: fixture.source,
    license: fixture.license,
    notes: fixture.notes,
  };
  console.log(JSON.stringify(details, null, 2));
  return details;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  verifyPdfDemoSample();
}
