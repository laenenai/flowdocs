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
    expect(pdfNames).toHaveLength(49);
    for (const name of [...pdfNames, 'provenance.json']) {
      expect(
        readFileSync(join(temporary, name)),
        `${name} differs from deterministic generator output`,
      ).toEqual(readFileSync(join(fixtureDir, name)));
    }

    execFileSync(process.execPath, [generator, '--output-dir', temporary, '--include-worst-case'], {
      stdio: 'pipe',
    });
    const fragment = Buffer.from('1 0 obj (', 'latin1');
    const expected = Buffer.alloc(15 * 1024 * 1024);
    for (let offset = 0; offset < expected.length; offset += fragment.length) {
      fragment.copy(expected, offset, 0, Math.min(fragment.length, expected.length - offset));
    }
    expect(
      readFileSync(join(temporary, 'quadratic-headers.pdf')),
      'optional worst-case artifact matches in-memory synthesis',
    ).toEqual(expected);
    expect(readFileSync(join(fixtureDir, 'provenance.json'), 'utf8')).not.toContain('quadratic-headers.pdf');
  } finally {
    rmSync(temporary, {recursive: true, force: true});
  }
}, 15_000);
