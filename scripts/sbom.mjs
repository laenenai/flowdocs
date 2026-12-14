#!/usr/bin/env node
/**
 * `npm run security:sbom` — writes reports/sbom.cdx.json.
 *
 * Generates a CycloneDX 1.5 JSON SBOM from the checked-in
 * package-lock.json (lockfileVersion 2/3 `packages` map): every installed
 * package becomes a component with its npm purl, registry integrity hash,
 * declared license, and CycloneDX scope (required / optional / excluded
 * for dev-only), plus the dependency graph resolved with Node's own
 * node_modules lookup rules (nested paths, scoped packages, and lockfile
 * link stubs for workspace packages).
 *
 * Zero npm dependencies on purpose: an SBOM generator is part of the
 * supply-chain gate, so it must not widen the dependency surface it
 * inventories. Only the lockfile, the workspace manifests, and installed
 * package.json license fields are read; no network access, no secrets.
 */
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const SBOM_RELATIVE_PATH = 'reports/sbom.cdx.json';
export const SPEC_VERSION = '1.5';
export const GENERATOR = 'scripts/sbom.mjs';
const NODE_MODULES = 'node_modules/';

// SPDX ids actually declared by this repository's dependencies (the release
// gate allowlists the same set). Anything else is emitted as a free-text
// license name or SPDX expression; nothing is silently reclassified.
const SPDX_IDS = new Set([
  'MIT', 'ISC', '0BSD', 'BSD-2-CLAUSE', 'BSD-3-CLAUSE', 'APACHE-2.0',
  'CC0-1.0', 'BLUEOAK-1.0.0', 'MPL-2.0', 'LGPL-3.0-OR-LATER',
  'LGPL-2.1-OR-LATER', 'UNLICENSE', 'ZLIB', 'WTFPL', 'PYTHON-2.0',
  'CC-BY-3.0', 'CC-BY-4.0', 'BSD-3-CLAUSE-CLEAR', 'POSTGRESQL', 'EPL-2.0',
]);

function readJson(file, what) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    throw new Error(`cannot read ${what}${code ? ` (${code})` : ''}`);
  }
}

function readLockfile(root) {
  const doc = readJson(path.join(root, 'package-lock.json'), 'package-lock.json');
  if (!doc || typeof doc !== 'object' || !doc.packages || typeof doc.packages !== 'object') {
    throw new Error('package-lock.json has no "packages" map (lockfileVersion 2 or 3 required)');
  }
  return doc;
}

/** Reads a package.json `license` field like the release gate does. */
function readLicenseField(pkg) {
  const license = pkg?.license;
  if (typeof license === 'string' && license.trim() !== '') return license.trim();
  if (license && typeof license === 'object' && typeof license.type === 'string') {
    return license.type.trim();
  }
  const legacy = pkg?.licenses;
  if (Array.isArray(legacy) && legacy.length > 0) {
    const parts = legacy
      .map((entry) =>
        typeof entry === 'string'
          ? entry.trim()
          : entry && typeof entry === 'object' && typeof entry.type === 'string'
            ? entry.type.trim()
            : '',
      )
      .filter(Boolean);
    if (parts.length > 0) return parts.join(' OR ');
  }
  return '';
}

/**
 * npm purls percent-encode the scope's leading @ per the purl spec,
 * e.g. pkg:npm/%40scope/name@1.0.0 (verified against cyclonedx-npm output).
 */
function toPurl(name, version) {
  let pkg = name;
  if (name.startsWith('@')) {
    const slash = name.indexOf('/');
    if (slash > 1) {
      pkg = `%40${name.slice(1, slash)}/${name.slice(slash + 1)}`;
    } else {
      pkg = `%40${name.slice(1)}`;
    }
  }
  return `pkg:npm/${pkg}${version ? `@${version}` : ''}`;
}

function licenseEntries(expression) {
  if (typeof expression !== 'string' || expression.trim() === '') return undefined;
  const text = expression.trim();
  if (/[\s()]|\b(AND|OR|WITH)\b/i.test(text)) {
    return [{expression: text}];
  }
  if (SPDX_IDS.has(text.toUpperCase())) {
    return [{license: {id: text}}];
  }
  return [{license: {name: text}}];
}

function integrityHashes(integrity) {
  if (typeof integrity !== 'string' || !integrity.includes('-')) return undefined;
  const [algorithm, digest] = integrity.split('-', 2);
  const alg = {sha512: 'SHA-512', sha384: 'SHA-384', sha256: 'SHA-256', sha1: 'SHA-1'}[algorithm];
  if (!alg || !digest) return undefined;
  try {
    return [{alg, content: Buffer.from(digest, 'base64').toString('hex')}];
  } catch {
    return undefined;
  }
}

function packageNameFromKey(key) {
  const idx = key.lastIndexOf(NODE_MODULES);
  return idx === -1 ? key : key.slice(idx + NODE_MODULES.length);
}

function declaredLicense(root, key) {
  try {
    return readLicenseField(
      readJson(path.join(root, key, 'package.json'), `${key} package manifest`),
    );
  } catch {
    return '';
  }
}

/**
 * Steps one scope up the lockfile's virtual node_modules tree, mirroring
 * Node's resolution order: strip the last package hop inside node_modules,
 * otherwise fall back to the parent directory (workspace trees), landing
 * on '' for the root scope.
 */
function ascendKey(dir) {
  const idx = dir.lastIndexOf('/' + NODE_MODULES);
  if (idx !== -1) return dir.slice(0, idx);
  if (dir.startsWith(NODE_MODULES) || dir === '') return '';
  const cut = dir.lastIndexOf('/');
  return cut <= 0 ? '' : dir.slice(0, cut);
}

/**
 * Resolves a declared dependency name to the lockfile key whose package
 * npm would actually load, walking node_modules scopes upward and
 * dereferencing workspace link stubs.
 */
function resolveDep(packages, fromKey, name) {
  let dir = fromKey;
  const from = packages[fromKey];
  if (fromKey !== '' && from?.link && typeof from.resolved === 'string') {
    dir = from.resolved;
  }
  for (let hops = 0; hops <= 128; hops++) {
    const candidate = dir === '' ? `${NODE_MODULES}${name}` : `${dir}/${NODE_MODULES}${name}`;
    const entry = packages[candidate];
    if (entry) {
      if (entry.link) {
        return typeof entry.resolved === 'string' && packages[entry.resolved] && !packages[entry.resolved].link
          ? entry.resolved
          : null;
      }
      return candidate;
    }
    if (dir === '') return null;
    dir = ascendKey(dir);
  }
  return null;
}

function componentScope(entry) {
  if (entry.optional) return 'optional';
  if (entry.dev) return 'excluded';
  return 'required';
}


/**
 * The PDFium engine is vendored, not resolved from package-lock.json. Add a
 * synthetic CycloneDX component from the committed provenance so the supply
 * chain gate inventories the engine, its wrapper, and the shipped WASM hash.
 */
function vendoredEngineComponent(root) {
  const provenanceFile = path.join(
    root,
    'packages/pdfium-wasm/vendor/pdfium/provenance.json',
  );
  if (!existsSync(provenanceFile)) return null;
  const provenance = readJson(provenanceFile, 'PDFium provenance');
  const name = provenance?.package;
  const version = provenance?.version;
  const tarball = provenance?.tarball;
  const artifacts = provenance?.artifacts;
  if (
    typeof name !== 'string' ||
    typeof version !== 'string' ||
    typeof tarball?.sha256 !== 'string' ||
    typeof artifacts?.['pdfium.wasm']?.sha256 !== 'string' ||
    typeof artifacts?.['pdfium.mjs']?.sha256 !== 'string'
  ) {
    throw new Error('PDFium provenance is missing its package or artifact hashes');
  }
  const ref = toPurl(name, version);
  return {
    type: 'library',
    'bom-ref': ref,
    name,
    version,
    purl: ref,
    scope: 'required',
    hashes: [{alg: 'SHA-256', content: tarball.sha256}],
    licenses: [{license: {id: 'MIT'}}],
    properties: [
      {name: 'pdfium:engine', value: String(provenance.engine?.library ?? 'PDFium')},
      {name: 'pdfium:build', value: String(provenance.engine?.build ?? 'unknown')},
      {name: 'pdfium:wrapper-sha256', value: artifacts['pdfium.mjs'].sha256},
      {name: 'pdfium:wasm-sha256', value: artifacts['pdfium.wasm'].sha256},
      {name: 'pdfium:licenses', value: String(provenance.engine?.licenses ?? 'unknown')},
      {name: 'pdfium:provenance', value: 'packages/pdfium-wasm/vendor/pdfium/provenance.json'},
      {
        name: 'pdfium:notices',
        value: 'packages/pdfium-wasm/vendor/pdfium/THIRD_PARTY_NOTICES.md',
      },
    ],
  };
}

export function buildSbom(root = ROOT) {
  const lock = readLockfile(root);
  const packages = lock.packages;
  const rootPackage = readJson(path.join(root, 'package.json'), 'package.json');
  if (typeof rootPackage.name !== 'string' || rootPackage.name.trim() === '') {
    throw new Error('package.json must name the root package');
  }
  const rootName = rootPackage.name.trim();
  const rootVersion =
    typeof rootPackage.version === 'string' && rootPackage.version.trim() !== ''
      ? rootPackage.version.trim()
      : '0.0.0';
  const rootRef = toPurl(rootName, rootVersion);

  const componentsByRef = new Map();
  const refByKey = new Map();

  for (const [key, entry] of Object.entries(packages)) {
    if (key === '') continue;
    if (!entry || typeof entry !== 'object') continue;
    if (entry.link) continue; // pointer to the workspace entry, not a component
    const name =
      typeof entry.name === 'string' && entry.name.trim() !== ''
        ? entry.name.trim()
        : packageNameFromKey(key);
    const version =
      typeof entry.version === 'string' && entry.version.trim() !== ''
        ? entry.version.trim()
        : null;
    const ref = toPurl(name, version);
    refByKey.set(key, ref);
    if (componentsByRef.has(ref)) continue;
    const hashes = integrityHashes(entry.integrity);
    const licenses = licenseEntries(declaredLicense(root, key));
    const component = {
      type: 'library',
      'bom-ref': ref,
      name,
      ...(version ? {version} : {}),
      purl: ref,
      scope: componentScope(entry),
      ...(hashes ? {hashes} : {}),
      ...(licenses ? {licenses} : {}),
    };
    componentsByRef.set(ref, component);
  }

  const dependsOnByRef = new Map();
  const contribute = (fromRef, toRef) => {
    if (fromRef === undefined || toRef === undefined || fromRef === toRef) return;
    let set = dependsOnByRef.get(fromRef);
    if (!set) {
      set = new Set();
      dependsOnByRef.set(fromRef, set);
    }
    set.add(toRef);
  };

  let unresolved = 0;
  for (const [key, entry] of Object.entries(packages)) {
    if (!entry || typeof entry !== 'object') continue;
    const fromRef = key === '' ? rootRef : refByKey.get(key);
    if (fromRef === undefined) continue;
    const declared = [
      ...Object.keys(entry.dependencies ?? {}),
      ...Object.keys(entry.devDependencies ?? {}),
    ];
    for (const name of declared) {
      const targetKey = resolveDep(packages, key, name);
      if (targetKey === null) {
        // Peer, platform-optional, or otherwise not installed by npm: counted
        // honestly instead of silently inventing an edge.
        unresolved += 1;
        continue;
      }
      contribute(fromRef, refByKey.get(targetKey));
    }
  }

  const engine = vendoredEngineComponent(root);
  if (engine !== null) {
    componentsByRef.set(engine['bom-ref'], engine);
    contribute(rootRef, engine['bom-ref']);
  }

  const refs = [...componentsByRef.keys()].sort();
  const dependencies = [rootRef, ...refs].map((ref) => ({
    ref,
    dependsOn: [...(dependsOnByRef.get(ref) ?? [])].sort(),
  }));

  const rootLicenses = licenseEntries(readLicenseField(rootPackage));
  const document = {
    bomFormat: 'CycloneDX',
    specVersion: SPEC_VERSION,
    serialNumber: `urn:uuid:${randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: {
        components: [
          {type: 'application', name: GENERATOR, version: '1'},
        ],
      },
      component: {
        type: 'application',
        'bom-ref': rootRef,
        name: rootName,
        version: rootVersion,
        purl: rootRef,
        ...(rootLicenses ? {licenses: rootLicenses} : {}),
      },
    },
    components: refs.map((ref) => componentsByRef.get(ref)),
    dependencies,
    properties: [
      {name: 'flowdoc:sbom:lockfile-version', value: String(lock.lockfileVersion ?? 'unknown')},
      {name: 'flowdoc:sbom:unresolved-dependencies', value: String(unresolved)},
    ],
  };
  return document;
}

export async function writeSbom(options = {}) {
  const root = options.root ?? ROOT;
  const outputFile = options.outputFile ?? path.join(root, SBOM_RELATIVE_PATH);
  const document = buildSbom(root);
  mkdirSync(path.dirname(outputFile), {recursive: true});
  writeFileSync(outputFile, `${JSON.stringify(document, null, 2)}\n`);
  return {file: outputFile, document};
}

async function main() {
  try {
    const {file, document} = await writeSbom();
    console.log('Security SBOM (CycloneDX)');
    console.log(`  root: ${document.metadata.component.name}@${document.metadata.component.version}`);
    console.log(`  components: ${document.components.length}`);
    console.log(`  dependency nodes: ${document.dependencies.length}`);
    console.log(`  unresolved declared dependencies (peer/platform): ${
      document.properties.find((property) =>
        property.name === 'flowdoc:sbom:unresolved-dependencies')?.value
    }`);
    console.log(`  OK: wrote ${path.relative(ROOT, file)}`);
  } catch (error) {
    console.log('Security SBOM (CycloneDX)');
    console.log(`  FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
