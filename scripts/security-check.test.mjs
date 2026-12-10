import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  CARGO_MANIFEST_DIR,
  CARGO_LOCK_RELATIVE_PATH,
  runSecurityCheck,
} from './security-check.mjs';
import {SBOM_RELATIVE_PATH, buildSbom, writeSbom} from './sbom.mjs';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(SCRIPTS, '..');
const ROOTS = [];

after(() => {
  for (const root of ROOTS) rmSync(root, {recursive: true, force: true});
});

/**
 * A throwaway tree with no packages/pdfium-wasm/Cargo.lock, so the cargo
 * stage's skip logic and the injected gates can be exercised offline.
 */
function makeTempRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'flowdoc-security-check-'));
  ROOTS.push(root);
  return root;
}

function makeCargoRoot() {
  const root = makeTempRoot();
  const lock = path.join(root, CARGO_LOCK_RELATIVE_PATH);
  mkdirSync(path.dirname(lock), {recursive: true});
  writeFileSync(lock, '# stub lockfile for the offline gate test\n');
  return root;
}

/**
 * Runs the whole gate against a fake `npm audit --audit-level=high` stage
 * whose metadata counts are handed in directly ({high, critical, ...}),
 * with clean release checks and no Rust project present.
 */
function runWithFakeAudit(counts, overrides = {}) {
  const blocking = (counts.critical ?? 0) + (counts.high ?? 0) > 0;
  return runSecurityCheck({
    root: makeTempRoot(),
    logger: () => {},
    runAuditGate: async () => ({
      name: 'npm audit --audit-level=high',
      ran: true,
      ok: !blocking,
      detail: blocking
        ? `${counts.high + counts.critical} advisory(ies) at high or above`
        : 'no advisories at high or above',
    }),
    runReleaseChecks: async () => ({
      name: 'existing release checks',
      ran: true,
      ok: true,
      detail: 'manifests, audit, licenses, and notices are clean',
    }),
    ...overrides,
  });
}

function cargoStage(result) {
  return result.stages.find((stage) => stage.name === 'cargo supply chain');
}

describe('security:check', () => {
  it('security:check fails on a high-severity audit finding', async () => {
    const result = await runWithFakeAudit({high: 1});
    assert.notEqual(result.status, 0);
  });

  it('passes when every gate is clean and no Rust project exists', async () => {
    const result = await runWithFakeAudit({high: 0, critical: 0});
    assert.equal(result.status, 0);
    assert.equal(result.stages.length, 3);
    assert.equal(cargoStage(result).ran, false);
  });

  it('fails when the existing release checks fail', async () => {
    const result = await runWithFakeAudit({high: 0, critical: 0}, {
      runReleaseChecks: async () => ({
        name: 'existing release checks',
        ran: true,
        ok: false,
        detail: 'unreviewed manifest change',
      }),
    });
    assert.notEqual(result.status, 0);
  });

  it('skips cargo gates when packages/pdfium-wasm/Cargo.lock is absent', async () => {
    const calls = [];
    const result = await runWithFakeAudit({high: 0, critical: 0}, {
      spawnCargo: (...args) => {
        calls.push(args);
        throw new Error('cargo must not run without a Rust project');
      },
    });
    assert.equal(result.status, 0);
    assert.equal(calls.length, 0);
    assert.equal(cargoStage(result).ran, false);
    assert.match(cargoStage(result).detail, /skipped/);
  });

  it('runs cargo audit and cargo deny when the Rust lockfile exists', async () => {
    const root = makeCargoRoot();
    const calls = [];
    const result = await runSecurityCheck({
      root,
      logger: () => {},
      runAuditGate: async () => ({
        name: 'npm audit --audit-level=high',
        ran: true,
        ok: true,
        detail: 'no advisories at high or above',
      }),
      runReleaseChecks: async () => ({
        name: 'existing release checks',
        ran: true,
        ok: true,
        detail: 'clean',
      }),
      spawnCargo: (args, cwd) => {
        calls.push({args, cwd});
        return {status: 0, stdout: '', stderr: ''};
      },
    });
    assert.equal(result.status, 0);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].args, ['audit']);
    assert.deepEqual(calls[1].args.slice(0, 2), ['deny', '--config']);
    assert.ok(calls[1].args.includes(path.join(root, 'deny.toml')));
    assert.equal(calls[0].cwd, path.join(root, CARGO_MANIFEST_DIR));
    assert.equal(calls[1].cwd, path.join(root, CARGO_MANIFEST_DIR));
    assert.equal(cargoStage(result).ran, true);
  });

  it('fails closed when cargo is unavailable', async () => {
    const root = makeCargoRoot();
    const result = await runSecurityCheck({
      root,
      logger: () => {},
      runAuditGate: async () => ({
        name: 'npm audit --audit-level=high',
        ran: true,
        ok: true,
        detail: 'no advisories at high or above',
      }),
      runReleaseChecks: async () => ({
        name: 'existing release checks',
        ran: true,
        ok: true,
        detail: 'clean',
      }),
      spawnCargo: () => ({error: {code: 'ENOENT'}, stdout: '', stderr: ''}),
    });
    assert.notEqual(result.status, 0);
    assert.match(cargoStage(result).detail, /not available/);
  });

  it('fails when cargo audit reports an advisory', async () => {
    const root = makeCargoRoot();
    const calls = [];
    const result = await runSecurityCheck({
      root,
      logger: () => {},
      runAuditGate: async () => ({
        name: 'npm audit --audit-level=high',
        ran: true,
        ok: true,
        detail: 'no advisories at high or above',
      }),
      runReleaseChecks: async () => ({
        name: 'existing release checks',
        ran: true,
        ok: true,
        detail: 'clean',
      }),
      spawnCargo: (args) => {
        calls.push(args);
        return args[0] === 'audit'
          ? {status: 1, stdout: 'RUSTSEC-0000-0000: advisory', stderr: ''}
          : {status: 0, stdout: '', stderr: ''};
      },
    });
    assert.notEqual(result.status, 0);
    assert.equal(calls.length, 1, 'cargo deny must not run after a failed cargo audit');
  });
});

describe('security CI wiring', () => {
  it('package.json wires the security gate scripts', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['security:check'], 'node scripts/security-check.mjs');
    assert.equal(pkg.scripts['security:sbom'], 'node scripts/sbom.mjs');
  });

  it('ci.yml runs a dedicated security job', () => {
    const workflow = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    assert.match(workflow, /^  security:$/m, 'the security job must exist');
    assert.match(workflow, /^  ci:$/m, 'the existing mise ci job must stay');
    assert.match(workflow, /^  parity:$/m, 'the existing parity job must stay');
    for (const needle of [
      'npm run security:check',
      'npm run security:sbom',
      'jdx/mise-action',
      'actions/upload-artifact',
      'RELEASE_BASE_REF',
    ]) {
      assert.ok(workflow.includes(needle), `ci.yml must mention ${needle}`);
    }
  });
});

// A minimal but structurally honest npm tree: a scoped prod dependency with
// its own nested dep, a dev-only package, and a workspace package reachable
// through a lockfile link stub.
function makeSbomRoot() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'flowdoc-sbom-'));
  ROOTS.push(root);

  writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture-app',
    version: '0.4.0',
    license: 'MIT',
    dependencies: {'@scope/dep': '^1.0.0'},
    devDependencies: {'dev-only': '^2.0.0'},
  }));

  const scopedIntegrity = `sha512-${'YWFh'.repeat(16)}`;
  writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({
    name: 'fixture-app',
    version: '0.4.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'fixture-app',
        version: '0.4.0',
        license: 'MIT',
        dependencies: {'@scope/dep': '^1.0.0'},
        devDependencies: {'dev-only': '^2.0.0'},
      },
      'node_modules/@scope/dep': {
        version: '1.2.3',
        resolved: 'https://registry.npmjs.org/@scope/dep/-/dep-1.2.3.tgz',
        integrity: scopedIntegrity,
        dependencies: {nested: '^3.0.0'},
      },
      'node_modules/dev-only': {
        version: '2.0.0',
        dev: true,
        integrity: `sha512-${'Y2Rl'.repeat(16)}`,
      },
      'node_modules/@scope/dep/node_modules/nested': {
        version: '3.0.1',
        integrity: `sha512-${'bmV3'.repeat(16)}`,
      },
      'node_modules/localws': {resolved: 'packages/localws', link: true},
      'packages/localws': {
        name: 'localws',
        version: '9.9.9',
        dependencies: {'dev-only': '^2.0.0'},
      },
    },
  }));

  const packages = [
    ['node_modules/@scope/dep', {name: '@scope/dep', version: '1.2.3', license: 'MIT'}],
    ['node_modules/dev-only', {name: 'dev-only', version: '2.0.0', license: 'Apache-2.0'}],
    [
      'node_modules/@scope/dep/node_modules/nested',
      {name: 'nested', version: '3.0.1', license: '(MIT OR Apache-2.0)'},
    ],
    ['packages/localws', {name: 'localws', version: '9.9.9', license: 'BSD-3-Clause'}],
  ];
  for (const [dir, manifest] of packages) {
    mkdirSync(path.join(root, dir), {recursive: true});
    writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify(manifest));
  }
  return root;
}

function componentByName(document, name) {
  return document.components.filter((component) => component.name === name);
}

function dependencyEntry(document, ref) {
  return document.dependencies.find((entry) => entry.ref === ref);
}

describe('security:sbom', () => {
  it('writes a CycloneDX document from the lockfile', async () => {
    const root = makeSbomRoot();
    const {file, document} = await writeSbom({root});
    assert.equal(file, path.join(root, SBOM_RELATIVE_PATH));
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), document);

    assert.equal(document.bomFormat, 'CycloneDX');
    assert.equal(document.specVersion, '1.5');
    assert.match(document.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
    assert.equal(document.version, 1);
    assert.ok(document.metadata.timestamp);
    assert.equal(document.metadata.component.name, 'fixture-app');
    assert.equal(document.metadata.component.version, '0.4.0');
    assert.equal(document.metadata.component.purl, 'pkg:npm/fixture-app@0.4.0');
    assert.equal(document.metadata.component.licenses[0].license.id, 'MIT');
    assert.ok(
      document.metadata.tools.components.some((tool) => tool.name === 'scripts/sbom.mjs'),
    );

    const scoped = componentByName(document, '@scope/dep');
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].type, 'library');
    assert.equal(scoped[0].version, '1.2.3');
    assert.equal(scoped[0].purl, 'pkg:npm/%40scope/dep@1.2.3');
    assert.equal(scoped[0].scope, 'required');
    assert.deepEqual(scoped[0].licenses, [{license: {id: 'MIT'}}]);
    const expectedHash = Buffer.from('YWFh'.repeat(16), 'base64').toString('hex');
    assert.deepEqual(scoped[0].hashes, [{alg: 'SHA-512', content: expectedHash}]);

    const devOnly = componentByName(document, 'dev-only')[0];
    assert.equal(devOnly.scope, 'excluded');
    assert.deepEqual(devOnly.licenses, [{license: {id: 'Apache-2.0'}}]);

    const nested = componentByName(document, 'nested')[0];
    assert.deepEqual(nested.licenses, [{expression: '(MIT OR Apache-2.0)'}]);

    const workspace = componentByName(document, 'localws');
    assert.equal(workspace.length, 1, 'the link stub must not become a second component');
    assert.equal(workspace[0].purl, 'pkg:npm/localws@9.9.9');
    assert.equal(workspace[0].licenses[0].license.id, 'BSD-3-Clause');
  });

  it('resolves nested and workspace dependency edges like npm', async () => {
    const {document} = await writeSbom({root: makeSbomRoot()});
    const rootEntry = dependencyEntry(document, 'pkg:npm/fixture-app@0.4.0');
    assert.deepEqual(rootEntry.dependsOn, [
      'pkg:npm/%40scope/dep@1.2.3',
      'pkg:npm/dev-only@2.0.0',
    ]);
    assert.deepEqual(
      dependencyEntry(document, 'pkg:npm/%40scope/dep@1.2.3').dependsOn,
      ['pkg:npm/nested@3.0.1'],
    );
    assert.deepEqual(
      dependencyEntry(document, 'pkg:npm/localws@9.9.9').dependsOn,
      ['pkg:npm/dev-only@2.0.0'],
    );
    assert.deepEqual(
      dependencyEntry(document, 'pkg:npm/nested@3.0.1').dependsOn,
      [],
    );
  });

  it('inventories the vendored PDFium engine from provenance', () => {
    const document = buildSbom(ROOT);
    const engine = document.components.find(
      (component) => component.name === '@hyzyla/pdfium',
    );
    assert.ok(engine, 'the vendored PDFium wrapper must be inventoried');
    assert.equal(engine.version, '3.0.1');
    assert.equal(engine.scope, 'required');
    assert.deepEqual(engine.licenses, [{license: {id: 'MIT'}}]);
    assert.ok(
      engine.properties.some(
        (property) =>
          property.name === 'pdfium:wasm-sha256' &&
          property.value ===
            'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c',
      ),
    );
    assert.ok(
      dependencyEntry(document, document.metadata.component['bom-ref'])
        .dependsOn.includes(engine['bom-ref']),
    );
  });

  it('defaults to reports/sbom.cdx.json', () => {
    assert.equal(SBOM_RELATIVE_PATH, 'reports/sbom.cdx.json');
  });

  it('inventories the real repository consistently', () => {
    const document = buildSbom(ROOT);
    assert.equal(document.metadata.component.name, 'lexical-collab-mvp');
    assert.ok(document.components.length > 100, 'the real lockfile tree must be inventoried');
    const refs = new Set(document.components.map((component) => component['bom-ref']));
    refs.add(document.metadata.component['bom-ref']);
    for (const dependency of document.dependencies) {
      assert.ok(refs.has(dependency.ref), `unknown dependency ref: ${dependency.ref}`);
      for (const target of dependency.dependsOn) {
        assert.ok(refs.has(target), `unknown dependsOn ref: ${target}`);
      }
    }
    for (const component of document.components) {
      assert.equal(component.type, 'library');
      assert.match(component.purl, /^pkg:npm\//);
    }
    assert.doesNotThrow(() => JSON.stringify(document));
  });
});
