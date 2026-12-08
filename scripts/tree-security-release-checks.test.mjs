import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  checkManifests,
  checkThirdPartyNotices,
  evaluateLicenses,
  readAllowlist,
} from './tree-security-release-checks.mjs';

const REPOS = [];
const ALLOWLIST = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'security-license-allowlist.json',
);

function git(root, args) {
  return execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
}

function makeRepo({workspace = true} = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'flowdoc-release-check-'));
  REPOS.push(root);
  git(root, ['init', '-q', '-b', 'master']);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'root'}));
  writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({lockfileVersion: 3}));
  if (workspace) {
    mkdirSync(path.join(root, 'packages', 'demo'), {recursive: true});
    writeFileSync(
      path.join(root, 'packages', 'demo', 'package.json'),
      JSON.stringify({name: '@demo/app'}),
    );
  }
  git(root, ['add', '-A']);
  git(root, ['-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'base']);
  return {root, base: git(root, ['rev-parse', 'HEAD'])};
}

function writeAllowlist(entry) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'flowdoc-allowlist-'));
  REPOS.push(root);
  const file = path.join(root, 'allowlist.json');
  writeFileSync(file, JSON.stringify({
    licenses: ['MIT'],
    acceptedExceptions: [entry],
    blockedPackages: [],
  }));
  return file;
}

const BASE_EXCEPTION = {
  license: 'LGPL-3.0-or-later',
  packages: ['@img/sharp-wasm32'],
  reason: 'test exception',
};

after(() => {
  for (const root of REPOS) rmSync(root, {recursive: true, force: true});
});

describe('dependency manifest release gate', () => {
  it('passes when manifests match the explicit release base', () => {
    const {root, base} = makeRepo();
    const result = checkManifests({root, baseRef: base});
    assert.equal(result.ok, true);
    assert.equal(result.baseSource, 'RELEASE_BASE_REF');
  });

  it('detects a committed workspace manifest change', () => {
    const {root, base} = makeRepo();
    writeFileSync(
      path.join(root, 'packages', 'demo', 'package.json'),
      JSON.stringify({name: '@demo/app', version: '1.0.1'}),
    );
    git(root, ['add', '-A']);
    git(root, ['-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'change manifest']);
    const result = checkManifests({root, baseRef: base});
    assert.equal(result.ok, false);
    assert.match(result.detail, /packages\/demo\/package\.json/);
  });

  it('detects a committed root lockfile change', () => {
    const {root, base} = makeRepo();
    writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({lockfileVersion: 99}));
    git(root, ['add', '-A']);
    git(root, ['-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'change lockfile']);
    const result = checkManifests({root, baseRef: base});
    assert.equal(result.ok, false);
    assert.match(result.detail, /package-lock\.json/);
  });

  it('detects an untracked workspace manifest in the working tree', () => {
    const {root, base} = makeRepo();
    mkdirSync(path.join(root, 'apps', 'new-app'), {recursive: true});
    writeFileSync(
      path.join(root, 'apps', 'new-app', 'package.json'),
      JSON.stringify({name: '@apps/new'}),
    );
    const result = checkManifests({root, baseRef: base});
    assert.equal(result.ok, false);
    assert.match(result.detail, /apps\/new-app\/package\.json/);
  });

  it('fails clearly when the release base cannot be resolved', () => {
    const {root} = makeRepo();
    const result = checkManifests({root, baseRef: 'does-not-exist'});
    assert.equal(result.ok, false);
    assert.match(result.detail, /cannot be resolved/);
  });

  it('resolves github/main by default and merge-base main as fallback', () => {
    const {root, base} = makeRepo();
    git(root, ['update-ref', 'refs/remotes/github/main', base]);
    const fromGithub = checkManifests({root});
    assert.equal(fromGithub.ok, true);
    assert.equal(fromGithub.baseSource, 'github/main');

    git(root, ['update-ref', '-d', 'refs/remotes/github/main']);
    git(root, ['update-ref', 'refs/heads/main', base]);
    const fromMain = checkManifests({root});
    assert.equal(fromMain.ok, true);
    assert.equal(fromMain.baseSource, 'merge-base main');
  });
});

describe('license exception release gate', () => {
  it('parses the shipped accepted-risk sharp decision with explicit approval', () => {
    const allowlist = readAllowlist(ALLOWLIST);
    const sharp = allowlist.acceptedExceptions.find((entry) =>
      entry.packages.includes('@img/sharp-wasm32'));
    assert.ok(sharp);
    assert.equal(sharp.status, 'accepted-risk');
    assert.equal(sharp.blocking, false);
    assert.equal(sharp.approvedBy, 'product owner');
    assert.equal(sharp.approvedAt, '2026-12-09');
    assert.match(sharp.note, /legal follow-up/i);
  });

  it('keeps the third-party notice for sharp and redlock', () => {
    const result = checkThirdPartyNotices([
      {kind: 'license', value: 'LGPL-3.0-or-later'},
      {kind: 'package', value: '@sesamecare-oss/redlock'},
    ]);
    assert.equal(result.ok, true);
    const notices = readFileSync(
      path.join(path.dirname(ALLOWLIST), '..', 'THIRD_PARTY_NOTICES.md'),
      'utf8',
    );
    assert.match(notices, /@img\/sharp/);
    assert.match(notices, /accepted-risk/);
    assert.match(notices, /legal follow-up/i);
    assert.match(notices, /@sesamecare-oss\/redlock/);
  });

  it('reports the redlock license-file metadata warning', () => {
    const allowlist = readAllowlist(ALLOWLIST);
    const result = evaluateLicenses([{
      name: '@sesamecare-oss/redlock',
      version: '1.4.0',
      expression: 'MIT',
      licenseSource: 'license-file',
      metadataExpression: 'UNLICENSED',
      licenseFile: 'LICENSE.md',
    }], allowlist);
    assert.equal(result.metadataWarnings.length, 1);
    assert.equal(result.metadataWarnings[0].name, '@sesamecare-oss/redlock');
    assert.equal(result.blocking.length, 0);
    assert.ok(result.requiredNotices.some((notice) =>
      notice.kind === 'package' && notice.value === '@sesamecare-oss/redlock'));
  });

  it('treats legal-pending as blocking instead of clearance', () => {
    const file = writeAllowlist({
      ...BASE_EXCEPTION,
      status: 'legal-pending',
    });
    const allowlist = readAllowlist(file);
    assert.equal(allowlist.acceptedExceptions[0].blocking, true);
    const result = evaluateLicenses([{
      name: '@img/sharp-wasm32',
      version: '0.35.6',
      expression: 'LGPL-3.0-or-later',
      licenseSource: 'package',
    }], allowlist);
    assert.equal(result.accepted.length, 0);
    assert.equal(result.blocking.length, 1);
    assert.match(result.blocking[0].reason, /legal review is pending/i);
  });

  it('accepts explicit accepted-risk and keeps its approval visible', () => {
    const file = writeAllowlist({
      ...BASE_EXCEPTION,
      status: 'accepted-risk',
      approvedBy: 'product owner',
      approvedAt: '2026-12-09',
      note: 'legal follow-up remains open',
    });
    const allowlist = readAllowlist(file);
    const result = evaluateLicenses([{
      name: '@img/sharp-wasm32',
      version: '0.35.6',
      expression: 'LGPL-3.0-or-later',
      licenseSource: 'package',
    }], allowlist);
    assert.equal(result.blocking.length, 0);
    assert.equal(result.accepted.length, 1);
    assert.equal(result.accepted[0].exceptions[0].approvedBy, 'product owner');
    assert.equal(result.accepted[0].exceptions[0].approvedAt, '2026-12-09');
  });

  it('rejects accepted-risk without approvedBy or approvedAt', () => {
    for (const missing of ['approvedBy', 'approvedAt']) {
      const entry = {
        ...BASE_EXCEPTION,
        status: 'accepted-risk',
        approvedBy: 'product owner',
        approvedAt: '2026-12-09',
      };
      delete entry[missing];
      assert.throws(
        () => readAllowlist(writeAllowlist(entry)),
        new RegExp(missing),
      );
    }
  });

  it('rejects unknown exception statuses', () => {
    assert.throws(
      () => readAllowlist(writeAllowlist({...BASE_EXCEPTION, status: 'whatever'})),
      /accepted-risk.*legal-pending/,
    );
  });
});
