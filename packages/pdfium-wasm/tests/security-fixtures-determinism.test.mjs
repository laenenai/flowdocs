// The committed security corpus must be reproducible, not merely hash-consistent
// with a second hand-edited artifact. Runtime versions explain compression drift.
import {execFileSync} from 'node:child_process';
import {
  mkdtempSync, readFileSync, readdirSync, rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect, test} from 'vitest';

const fixtureDir = fileURLToPath(new URL('../test-fixtures/security/', import.meta.url));
const generator = fileURLToPath(new URL('../test-fixtures/security/generate.mjs', import.meta.url));

test('regenerates every synthetic security fixture byte-for-byte on the recorded runtime', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'flowdoc-pdf-security-'));
  try {
    execFileSync(process.execPath, [generator, '--output-dir', temporary], {stdio: 'pipe'});
    const committed = JSON.parse(readFileSync(join(fixtureDir, 'provenance.json'), 'utf8'));
    expect(committed.runtime).toEqual({node: process.version, zlib: process.versions.zlib});

    const pdfNames = readdirSync(fixtureDir).filter((name) => name.endsWith('.pdf')).sort();
    expect(pdfNames).toHaveLength(23);
    for (const name of [...pdfNames, 'provenance.json']) {
      expect(
        readFileSync(join(temporary, name)),
        `${name} differs from deterministic generator output`,
      ).toEqual(readFileSync(join(fixtureDir, name)));
    }
  } finally {
    rmSync(temporary, {recursive: true, force: true});
  }
});
