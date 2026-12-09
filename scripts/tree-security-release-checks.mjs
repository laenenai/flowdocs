#!/usr/bin/env node
/**
 * Release gate for dependency manifests, npm advisories, and installed-package
 * licenses.
 *
 * The check is read-only and intentionally conservative:
 * - package.json and package-lock.json must match the checked-in revision and
 *   must not have untracked changes.
 * - npm audit must be available and report no high or critical advisories.
 * - every installed package license must be allowlisted. Scoped accepted
 *   exceptions are reported as non-blocking; blocked packages fail the gate.
 *
 * Output is limited to package names, versions, license identifiers,
 * severities, advisory titles/IDs, and counts. Paths, environment values,
 * tokens, and file contents are never printed.
 */
import {spawnSync} from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {createHash} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const ALLOWLIST_FILE = path.join(ROOT, 'scripts/security-license-allowlist.json');
const MANIFEST_ALLOWLIST_FILE = path.join(ROOT, 'scripts/security-release-manifest.json');
/**
 * Root and workspace dependency manifests plus every conventional lockfile.
 * Git pathspecs are used so committed branch changes are compared against the
 * resolved release base, not merely the current working tree.
 */
const MANIFEST_PATTERNS = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'packages/*/package.json',
  'packages/*/package-lock.json',
  'packages/*/npm-shrinkwrap.json',
  'packages/*/yarn.lock',
  'packages/*/pnpm-lock.yaml',
  'apps/*/package.json',
  'apps/*/package-lock.json',
  'apps/*/npm-shrinkwrap.json',
  'apps/*/yarn.lock',
  'apps/*/pnpm-lock.yaml',
];
const AUDIT_TIMEOUT_MS = 120_000;
const SEVERITY_ORDER = ['critical', 'high', 'moderate', 'low', 'info'];
const SEVERITY_RANK = new Map(SEVERITY_ORDER.map((severity, index) => [severity, index]));

export function readAllowlist(filePath = ALLOWLIST_FILE) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    throw new Error(
      `cannot read scripts/security-license-allowlist.json${code ? ` (${code})` : ''}`,
    );
  }
  if (!parsed || !Array.isArray(parsed.licenses) || parsed.licenses.length === 0) {
    throw new Error(
      'scripts/security-license-allowlist.json must contain a non-empty "licenses" array',
    );
  }
  const licenses = [];
  for (const value of parsed.licenses) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new Error(
        'scripts/security-license-allowlist.json contains a non-string license entry',
      );
    }
    licenses.push(value.trim());
  }

  if (
    parsed.acceptedExceptions !== undefined &&
    !Array.isArray(parsed.acceptedExceptions)
  ) {
    throw new Error(
      'scripts/security-license-allowlist.json "acceptedExceptions" must be an array',
    );
  }

  const acceptedExceptions = [];
  for (const [index, entry] of (parsed.acceptedExceptions ?? []).entries()) {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`acceptedExceptions[${index}] must be an object`);
    }
    if (typeof entry.license !== 'string' || entry.license.trim() === '') {
      throw new Error(`acceptedExceptions[${index}] must name a license`);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      throw new Error(`acceptedExceptions[${index}] must include a reason`);
    }
    const status =
      typeof entry.status === 'string' ? entry.status.trim() : '';
    // "legal-pending" is deliberately blocking: an unresolved legal question
    // can never count as clearance. Only an explicit accepted-risk decision
    // with named approver and date may pass, and it stays visible in output.
    if (status !== 'accepted-risk' && status !== 'legal-pending') {
      throw new Error(
        `acceptedExceptions[${index}] status must be "accepted-risk" or "legal-pending"`,
      );
    }
    let approvedBy = null;
    let approvedAt = null;
    if (status === 'accepted-risk') {
      if (typeof entry.approvedBy !== 'string' || entry.approvedBy.trim() === '') {
        throw new Error(
          `acceptedExceptions[${index}] accepted-risk requires a non-empty approvedBy`,
        );
      }
      if (
        typeof entry.approvedAt !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(entry.approvedAt.trim()) ||
        Number.isNaN(Date.parse(entry.approvedAt.trim()))
      ) {
        throw new Error(
          `acceptedExceptions[${index}] accepted-risk requires approvedAt as YYYY-MM-DD`,
        );
      }
      approvedBy = entry.approvedBy.trim();
      approvedAt = entry.approvedAt.trim();
    }
    const note =
      typeof entry.note === 'string' && entry.note.trim() !== ''
        ? entry.note.trim()
        : null;

    const packages = [];
    if (entry.packages !== undefined) {
      if (
        !Array.isArray(entry.packages) ||
        entry.packages.some((value) => typeof value !== 'string' || value.trim() === '')
      ) {
        throw new Error(`acceptedExceptions[${index}] packages must be non-empty strings`);
      }
      packages.push(...entry.packages.map((value) => value.trim()));
    }

    let matcher = null;
    if (entry.match !== undefined) {
      if (typeof entry.match !== 'string' || entry.match.trim() === '') {
        throw new Error(`acceptedExceptions[${index}] match must be a non-empty string`);
      }
      try {
        matcher = new RegExp(entry.match);
      } catch {
        throw new Error(`acceptedExceptions[${index}] has an invalid match pattern`);
      }
    }
    if (packages.length === 0 && !matcher) {
      throw new Error(
        `acceptedExceptions[${index}] must scope itself with packages or match`,
      );
    }

    acceptedExceptions.push({
      license: entry.license.trim(),
      packages,
      matcher,
      reason: entry.reason.trim(),
      status,
      blocking: status !== 'accepted-risk',
      approvedBy,
      approvedAt,
      note,
    });
  }

  if (
    parsed.licenseSelections !== undefined &&
    !Array.isArray(parsed.licenseSelections)
  ) {
    throw new Error(
      'scripts/security-license-allowlist.json "licenseSelections" must be an array',
    );
  }

  const licenseSelections = [];
  for (const [index, entry] of (parsed.licenseSelections ?? []).entries()) {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`licenseSelections[${index}] must be an object`);
    }
    for (const field of ['package', 'expression', 'selected', 'reason']) {
      if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
        throw new Error(`licenseSelections[${index}] must include a non-empty ${field}`);
      }
    }
    if (
      entry.version !== undefined &&
      (typeof entry.version !== 'string' || entry.version.trim() === '')
    ) {
      throw new Error(`licenseSelections[${index}] version must be a non-empty string`);
    }
    const selected = entry.selected.trim();
    if (!licenses.some((license) => license.toLowerCase() === selected.toLowerCase())) {
      throw new Error(
        `licenseSelections[${index}] selected license ${selected} is not in the allowlist`,
      );
    }
    licenseSelections.push({
      package: entry.package.trim(),
      version: entry.version?.trim() ?? null,
      expression: entry.expression.trim(),
      selected,
      reason: entry.reason.trim(),
    });
  }

  if (parsed.blockedPackages !== undefined && !Array.isArray(parsed.blockedPackages)) {
    throw new Error(
      'scripts/security-license-allowlist.json "blockedPackages" must be an array',
    );
  }

  const blockedPackages = [];
  for (const [index, entry] of (parsed.blockedPackages ?? []).entries()) {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`blockedPackages[${index}] must be an object`);
    }
    if (entry.blocking !== true) {
      throw new Error(`blockedPackages[${index}] must set blocking to true`);
    }
    const packageName =
      typeof entry.package === 'string' && entry.package.trim() !== ''
        ? entry.package.trim()
        : '';
    let matcher = null;
    if (entry.match !== undefined) {
      if (typeof entry.match !== 'string' || entry.match.trim() === '') {
        throw new Error(`blockedPackages[${index}] match must be a non-empty string`);
      }
      try {
        matcher = new RegExp(entry.match);
      } catch {
        throw new Error(`blockedPackages[${index}] has an invalid match pattern`);
      }
    }
    if (!packageName && !matcher) {
      throw new Error(`blockedPackages[${index}] must name a package or match pattern`);
    }
    blockedPackages.push({
      package: packageName,
      matcher,
      license:
        typeof entry.license === 'string' && entry.license.trim() !== ''
          ? entry.license.trim()
          : '',
      reason:
        typeof entry.reason === 'string' && entry.reason.trim() !== ''
          ? entry.reason.trim()
          : 'package is on the blocking list',
      blocking: true,
    });
  }

  return {
    licenses,
    allowed: new Set(licenses.map((license) => license.toLowerCase())),
    acceptedExceptions,
    licenseSelections,
    blockedPackages,
  };
}

function ruleMatchesPackage(rule, packageName) {
  if (rule.packages && rule.packages.includes(packageName)) return true;
  if (rule.package && rule.package === packageName) return true;
  if (rule.matcher && rule.matcher.test(packageName)) return true;
  return false;
}

function safeLabel(value, maxLength = 120) {
  let text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const home = process.env.HOME;
  if (home) text = text.split(home).join('<home>');
  text = text.split(ROOT).join('<repo>');
  text = text.replace(/https?:\/\/\S+/gi, '<url>');
  if (text.length > maxLength) text = `${text.slice(0, maxLength - 3)}...`;
  return text || '(none)';
}

function safePackageName(value) {
  return safeLabel(value, 200).replace(/[^A-Za-z0-9@/._+-]/g, '?');
}

function git(root, args) {
  return spawnSync('git', args, {cwd: root, encoding: 'utf8'});
}

function verifyRevision(root, ref) {
  if (typeof ref !== 'string' || ref.trim() === '') return null;
  const result = git(root, ['rev-parse', '--verify', '--quiet', `${ref.trim()}^{commit}`]);
  if (result.error || result.status !== 0) return null;
  const resolved = String(result.stdout ?? '').trim();
  return resolved === '' ? null : resolved;
}

/**
 * Resolves the release base without network access:
 * 1. explicit RELEASE_BASE_REF (or a caller-supplied override),
 * 2. the fetched github/main remote-tracking ref,
 * 3. the merge-base of main and HEAD.
 * An unresolvable explicit base is an error, never a silent pass.
 */
export function resolveBaseRevision(root = ROOT, explicitRef) {
  const configured = explicitRef ?? process.env.RELEASE_BASE_REF;
  if (typeof configured === 'string' && configured.trim() !== '') {
    const ref = verifyRevision(root, configured);
    if (ref === null) {
      throw new Error(
        `release base "${safeLabel(configured, 80)}" cannot be resolved; fetch it or set RELEASE_BASE_REF to an existing revision`,
      );
    }
    return {ref, source: 'RELEASE_BASE_REF'};
  }

  const githubMain = verifyRevision(root, 'github/main');
  if (githubMain !== null) return {ref: githubMain, source: 'github/main'};

  const main = verifyRevision(root, 'main');
  if (main !== null) {
    const mergeBase = git(root, ['merge-base', main, 'HEAD']);
    if (!mergeBase.error && mergeBase.status === 0) {
      const ref = String(mergeBase.stdout ?? '').trim();
      if (ref !== '') return {ref, source: 'merge-base main'};
    }
  }

  throw new Error(
    'cannot resolve a release base; fetch github/main or main, or set RELEASE_BASE_REF explicitly',
  );
}

function changedManifestFiles(root, baseRef) {
  const result = git(root, [
    '-c', 'core.pager=cat', 'diff', '--name-only', '--no-ext-diff',
    `${baseRef}...HEAD`, '--', ...MANIFEST_PATTERNS,
  ]);
  if (result.error || result.status !== 0) return null;
  return String(result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function fileSha256(root, relativePath) {
  return createHash('sha256')
    .update(readFileSync(path.join(root, relativePath)))
    .digest('hex');
}

/**
 * Reads the explicit, reviewed list of intentional manifest deltas. Each entry
 * names one manifest/lockfile and the exact SHA-256 it must have. Any other
 * delta fails the gate, and editing an allowlisted file without updating its
 * hash also fails, so this cannot silently accept new dependency changes.
 */
export function readManifestAllowlist(filePath = MANIFEST_ALLOWLIST_FILE) {
  if (!existsSync(filePath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    throw new Error(`cannot read scripts/security-release-manifest.json${code ? ` (${code})` : ''}`);
  }
  if (!parsed || !Array.isArray(parsed.intentionalChanges)) {
    throw new Error('scripts/security-release-manifest.json must contain an "intentionalChanges" array');
  }
  const entries = [];
  for (const [index, entry] of parsed.intentionalChanges.entries()) {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`intentionalChanges[${index}] must be an object`);
    }
    if (typeof entry.file !== 'string' || entry.file.trim() === '') {
      throw new Error(`intentionalChanges[${index}] must name a file`);
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256.trim())) {
      throw new Error(`intentionalChanges[${index}] sha256 must be 64 lowercase hex characters`);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      throw new Error(`intentionalChanges[${index}] must include a reason`);
    }
    entries.push({
      file: entry.file.trim(),
      sha256: entry.sha256.trim(),
      reason: entry.reason.trim(),
    });
  }
  return entries;
}

/**
 * Fails when a dependency manifest or lockfile differs from the release base,
 * whether the change is committed on the branch or still in the working tree.
 */
export function checkManifests(options = {}) {
  const root = options.root ?? ROOT;
  const result = {
    ok: false,
    detail: '',
    base: null,
    baseSource: null,
  };

  let base;
  try {
    base = resolveBaseRevision(root, options.baseRef);
  } catch (error) {
    result.detail = error instanceof Error ? error.message : String(error);
    return result;
  }
  result.base = base.ref;
  result.baseSource = base.source;

  // Three-dot compares the merge-base to HEAD: exactly the branch's committed
  // manifest changes, independent of unrelated commits on the base branch.
  const diff = git(root, [
    '-c', 'core.pager=cat', 'diff', '--no-ext-diff', '--exit-code',
    `${base.ref}...HEAD`, '--', ...MANIFEST_PATTERNS,
  ]);
  if (diff.error) {
    result.detail = `git diff could not run${diff.error.code ? ` (${diff.error.code})` : ''}`;
    return result;
  }
  if (diff.status !== 0 && diff.status !== 1) {
    result.detail = `git diff failed with exit ${diff.status}`;
    return result;
  }

  const status = git(root, ['status', '--porcelain', '--', ...MANIFEST_PATTERNS]);
  if (status.error) {
    result.detail = `git status could not run${status.error.code ? ` (${status.error.code})` : ''}`;
    return result;
  }
  if (status.status !== 0) {
    result.detail = `git status failed with exit ${status.status}`;
    return result;
  }

  const statusLines = String(status.stdout ?? '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean);

  if (diff.status === 1 || statusLines.length > 0) {
    const committed = changedManifestFiles(root, base.ref) ?? [];
    const working = statusLines
      .map((line) => line.slice(3).replace(/^"|"$/g, ''));
    const names = [...new Set([...committed, ...working])];
    let allowlist;
    try {
      allowlist = readManifestAllowlist(
        options.manifestAllowlist ?? path.join(root, 'scripts/security-release-manifest.json'),
      );
    } catch (error) {
      result.detail = error instanceof Error ? error.message : String(error);
      return result;
    }
    const reviewed = new Map(allowlist.map((entry) => [entry.file, entry]));
    const unexpected = [];
    const stale = [];
    for (const name of names) {
      const entry = reviewed.get(name);
      if (entry === undefined) {
        unexpected.push(name);
        continue;
      }
      const actual = fileSha256(root, name);
      if (actual !== entry.sha256) {
        stale.push(`${name} (expected ${entry.sha256}, got ${actual})`);
      }
    }
    if (unexpected.length > 0 || stale.length > 0) {
      const details = [];
      if (unexpected.length > 0) details.push(`unreviewed: ${unexpected.join(', ')}`);
      if (stale.length > 0) details.push(`hash mismatch: ${stale.join('; ')}`);
      result.detail = `${details.join('; ')} relative to ${safeLabel(base.source, 60)}`;
      return result;
    }
    result.ok = true;
    result.allowlisted = names.map((file) => {
      const entry = reviewed.get(file);
      return {file, reason: entry.reason};
    });
    return result;
  }

  result.ok = true;
  result.allowlisted = [];
  return result;
}

function parseAuditJson(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function auditFailureReason(result) {
  if (result.error) {
    return `could not start npm (${result.error.code ?? 'spawn error'})`;
  }
  if (result.signal) {
    return `terminated by ${result.signal}`;
  }
  const stderr = String(result.stderr ?? '');
  const networkCode = /\b(E[A-Z][A-Z0-9_]+)\b/.exec(stderr);
  if (networkCode) {
    return `registry/network unavailable (${networkCode[1]})`;
  }
  return `exit ${result.status ?? 'unknown'} without a usable JSON report`;
}

function runAudit() {
  const result = spawnSync('npm', ['audit', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: AUDIT_TIMEOUT_MS,
  });

  const report = parseAuditJson(result.stdout);
  if (!report || typeof report !== 'object') {
    return {
      ok: false,
      detail: auditFailureReason(result),
      counts: null,
      total: 0,
      entries: [],
    };
  }

  if (report.error) {
    const code =
      typeof report.error.code === 'string' && /^E[A-Z0-9_]+$/.test(report.error.code)
        ? report.error.code
        : 'audit error';
    return {
      ok: false,
      detail: `registry/network unavailable (${code})`,
      counts: null,
      total: 0,
      entries: [],
    };
  }

  const meta = report.metadata?.vulnerabilities ?? {};
  const counts = {};
  for (const severity of SEVERITY_ORDER) {
    const value = Number(meta[severity]);
    counts[severity] = Number.isFinite(value) && value > 0 ? value : 0;
  }

  const vulnerabilities = report.vulnerabilities;
  const entries = [];
  if (vulnerabilities && typeof vulnerabilities === 'object') {
    for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
      if (!vulnerability || typeof vulnerability !== 'object') continue;
      const severity = SEVERITY_ORDER.includes(vulnerability.severity)
        ? vulnerability.severity
        : 'unknown';
      const advisories = [];
      if (Array.isArray(vulnerability.via)) {
        for (const via of vulnerability.via) {
          if (typeof via === 'string') {
            advisories.push(`via ${safePackageName(via)}`);
          } else if (via && typeof via === 'object') {
            const id =
              typeof via.source === 'number' || typeof via.source === 'string'
                ? String(via.source)
                : 'unknown';
            const title = via.title ? `: ${safeLabel(via.title)}` : '';
            advisories.push(`advisory ${safeLabel(id, 80)}${title}`);
          }
        }
      }
      entries.push({
        name: safePackageName(name),
        severity,
        advisories: [...new Set(advisories)].sort(),
      });
    }
  }

  entries.sort((left, right) => {
    const leftRank = SEVERITY_RANK.get(left.severity) ?? SEVERITY_ORDER.length;
    const rightRank = SEVERITY_RANK.get(right.severity) ?? SEVERITY_ORDER.length;
    if (leftRank !== rightRank) return leftRank - rightRank;
    return left.name.localeCompare(right.name);
  });

  if (!SEVERITY_ORDER.some((severity) => meta[severity] !== undefined)) {
    for (const severity of SEVERITY_ORDER) counts[severity] = 0;
    for (const entry of entries) {
      if (counts[entry.severity] !== undefined) counts[entry.severity] += 1;
    }
  }

  const reportedTotal = Number(meta.total);
  const total =
    Number.isFinite(reportedTotal) && reportedTotal >= 0
      ? reportedTotal
      : SEVERITY_ORDER.reduce((sum, severity) => sum + counts[severity], 0);

  const highOrCritical = counts.high + counts.critical > 0;
  return {
    ok: !highOrCritical,
    detail: highOrCritical
      ? `${counts.high + counts.critical} high/critical vulnerabilities`
      : 'no high or critical vulnerabilities',
    counts,
    total,
    entries,
    highOrCritical,
  };
}

function tokenizeExpression(expression) {
  const tokens = [];
  let index = 0;
  while (index < expression.length) {
    const character = expression[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === '(' || character === ')') {
      tokens.push(character);
      index += 1;
      continue;
    }
    const match = /^[A-Za-z0-9][A-Za-z0-9.+:-]*/.exec(expression.slice(index));
    if (!match) throw new Error('invalid SPDX character');
    tokens.push(match[0]);
    index += match[0].length;
  }
  return tokens;
}

/**
 * Parse the SPDX expression subset used by package.json license fields.
 * Returns every referenced license leaf; WITH exceptions are not licenses.
 */
function parseLicenseExpression(expression) {
  const tokens = tokenizeExpression(expression);
  if (tokens.length === 0) throw new Error('empty SPDX expression');
  let index = 0;
  const leaves = [];

  const isOperator = (token) =>
    typeof token === 'string' && ['AND', 'OR', 'WITH'].includes(token.toUpperCase());

  function parseAtom() {
    const token = tokens[index];
    if (token === '(') {
      index += 1;
      const node = parseOr();
      if (tokens[index] !== ')') throw new Error('missing closing parenthesis');
      index += 1;
      return node;
    }
    if (!token || token === ')' || isOperator(token)) {
      throw new Error('expected a license identifier');
    }
    index += 1;
    const license = token;
    let exception;
    if (tokens[index] && tokens[index].toUpperCase() === 'WITH') {
      index += 1;
      const candidate = tokens[index];
      if (!candidate || candidate === ')' || isOperator(candidate)) {
        throw new Error('missing license exception');
      }
      exception = candidate;
      index += 1;
    }
    leaves.push(license);
    return {type: 'license', license, exception};
  }

  function parseAnd() {
    let node = parseAtom();
    while (tokens[index] && tokens[index].toUpperCase() === 'AND') {
      index += 1;
      node = {type: 'and', left: node, right: parseAtom()};
    }
    return node;
  }

  function parseOr() {
    let node = parseAnd();
    while (tokens[index] && tokens[index].toUpperCase() === 'OR') {
      index += 1;
      node = {type: 'or', left: node, right: parseAnd()};
    }
    return node;
  }

  parseOr();
  if (index !== tokens.length) throw new Error('unexpected trailing tokens');
  return leaves;
}

function readLicenseExpression(pkg) {
  const license = pkg.license;
  if (typeof license === 'string' && license.trim() !== '') {
    return license.trim();
  }
  if (license && typeof license === 'object' && typeof license.type === 'string') {
    return license.type.trim();
  }

  const legacy = pkg.licenses;
  if (Array.isArray(legacy)) {
    const parts = legacy
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim();
        if (entry && typeof entry === 'object' && typeof entry.type === 'string') {
          return entry.type.trim();
        }
        return '';
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join(' OR ');
  }
  if (legacy && typeof legacy === 'object' && typeof legacy.type === 'string') {
    return legacy.type.trim();
  }

  return '';
}

/**
 * A package can ship a conventional license file while its package.json
 * `license` field is missing or (as with @sesamecare-oss/redlock@1.4.0) says
 * "UNLICENSED". The license file is the grant; the metadata field is not.
 * We only fall back to the file in that case, and report the metadata
 * mismatch as a non-blocking warning.
 */
const LICENSE_FILE_NAMES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'LICENCE',
  'LICENCE.md',
  'COPYING',
  'COPYING.md',
];
const MAX_LICENSE_FILE_BYTES = 1024 * 1024;

function detectLicenseText(text) {
  const normalized = text.toLowerCase();
  if (
    normalized.includes('mit license') ||
    (normalized.includes('permission is hereby granted, free of charge') &&
      normalized.includes('the above copyright notice'))
  ) {
    return 'MIT';
  }
  if (
    normalized.includes('apache license') &&
    normalized.includes('version 2.0')
  ) {
    return 'Apache-2.0';
  }
  if (normalized.includes('redistribution and use in source and binary forms')) {
    return normalized.includes('neither the name') ||
      normalized.includes('names of its contributors')
      ? 'BSD-3-Clause'
      : 'BSD-2-Clause';
  }
  if (
    normalized.includes('isc license') ||
    (normalized.includes('permission to use, copy, modify, and/or distribute') &&
      normalized.includes('the above copyright notice'))
  ) {
    return 'ISC';
  }
  if (
    normalized.includes('mozilla public license') &&
    normalized.includes('2.0')
  ) {
    return 'MPL-2.0';
  }
  if (
    normalized.includes('gnu lesser general public license') &&
    normalized.includes('version 3')
  ) {
    return 'LGPL-3.0-or-later';
  }
  if (normalized.includes('blue oak model license')) {
    return 'BlueOak-1.0.0';
  }
  if (
    normalized.includes('zero-clause bsd') ||
    normalized.includes('0bsd')
  ) {
    return '0BSD';
  }
  if (normalized.includes('cc0 1.0')) {
    return 'CC0-1.0';
  }
  return null;
}

function readLicenseFile(packageDir) {
  for (const fileName of LICENSE_FILE_NAMES) {
    const filePath = path.join(packageDir, fileName);
    let stats;
    try {
      stats = statSync(filePath);
    } catch {
      continue;
    }
    if (!stats.isFile() || stats.size === 0 || stats.size > MAX_LICENSE_FILE_BYTES) {
      continue;
    }
    let text;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const expression = detectLicenseText(text);
    if (expression !== null) {
      return {expression, file: fileName};
    }
    return {expression: null, file: fileName};
  }
  return null;
}

function collectInstalledPackages() {
  const packageMap = new Map();
  const seenRealPaths = new Set();
  const seenNodeModulesDirs = new Set();
  const state = {
    skippedLinks: 0,
    metadataErrors: 0,
    readErrors: 0,
  };

  function visitPackage(packageDir, dirent) {
    if (dirent.isSymbolicLink()) {
      // Workspace packages are symlinked from the repo and carry the repo's
      // own license; they are not installed third-party dependencies.
      state.skippedLinks += 1;
      return;
    }
    if (!dirent.isDirectory()) return;

    let realDir;
    try {
      realDir = realpathSync(packageDir);
    } catch {
      state.readErrors += 1;
      return;
    }
    if (seenRealPaths.has(realDir)) return;
    seenRealPaths.add(realDir);

    const packageJsonPath = path.join(packageDir, 'package.json');
    if (existsSync(packageJsonPath)) {
      let pkg;
      try {
        pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
      } catch {
        state.metadataErrors += 1;
        pkg = null;
      }
      if (pkg && typeof pkg === 'object') {
        const name = typeof pkg.name === 'string' ? pkg.name : path.basename(packageDir);
        const version = typeof pkg.version === 'string' ? pkg.version : 'unknown';
        const metadataExpression = readLicenseExpression(pkg);
        let expression = metadataExpression;
        let licenseSource = metadataExpression === '' ? 'missing' : 'package';
        let licenseFile = null;
        if (
          metadataExpression === '' ||
          metadataExpression.toUpperCase() === 'UNLICENSED'
        ) {
          const fromFile = readLicenseFile(packageDir);
          if (fromFile !== null) {
            licenseFile = fromFile.file;
            if (fromFile.expression !== null) {
              expression = fromFile.expression;
              licenseSource = 'license-file';
            }
          }
        }
        const key = `${name}@${version}`;
        if (!packageMap.has(key)) {
          packageMap.set(key, {
            name,
            version,
            expression,
            licenseSource,
            metadataExpression: metadataExpression || null,
            licenseFile,
            license: expression || '(missing)',
          });
        }
      }
    }

    const nestedNodeModules = path.join(packageDir, 'node_modules');
    if (existsSync(nestedNodeModules)) {
      walkNodeModules(nestedNodeModules);
    }
  }

  function walkNodeModules(nodeModulesDir) {
    let realNodeModulesDir;
    try {
      realNodeModulesDir = realpathSync(nodeModulesDir);
    } catch {
      state.readErrors += 1;
      return;
    }
    if (seenNodeModulesDirs.has(realNodeModulesDir)) return;
    seenNodeModulesDirs.add(realNodeModulesDir);

    let entries;
    try {
      entries = readdirSync(nodeModulesDir, {withFileTypes: true});
    } catch {
      state.readErrors += 1;
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const entryPath = path.join(nodeModulesDir, entry.name);
      if (entry.name.startsWith('@')) {
        if (entry.isSymbolicLink()) {
          state.skippedLinks += 1;
          continue;
        }
        if (!entry.isDirectory()) continue;
        let scopedEntries;
        try {
          scopedEntries = readdirSync(entryPath, {withFileTypes: true});
        } catch {
          state.readErrors += 1;
          continue;
        }
        scopedEntries.sort((left, right) => left.name.localeCompare(right.name));
        for (const scopedEntry of scopedEntries) {
          if (scopedEntry.name.startsWith('.')) continue;
          visitPackage(path.join(entryPath, scopedEntry.name), scopedEntry);
        }
        continue;
      }
      visitPackage(entryPath, entry);
    }
  }

  function workspaceDirectories() {
    let rootPackage;
    try {
      rootPackage = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    } catch {
      return [];
    }
    const patterns = Array.isArray(rootPackage.workspaces) ? rootPackage.workspaces : [];
    const directories = new Set();
    for (const pattern of patterns) {
      if (typeof pattern !== 'string' || pattern.trim() === '') continue;
      const cleaned = pattern.replace(/^\.\//, '');
      if (!cleaned.includes('*')) {
        const candidate = path.join(ROOT, cleaned);
        if (existsSync(candidate)) directories.add(candidate);
        continue;
      }
      const segments = cleaned.split('/');
      const wildcard = segments.indexOf('*');
      if (wildcard !== segments.length - 1) continue;
      const parent = path.join(ROOT, ...segments.slice(0, wildcard));
      let children;
      try {
        children = readdirSync(parent, {withFileTypes: true});
      } catch {
        continue;
      }
      for (const child of children) {
        if (!child.isDirectory() || child.isSymbolicLink()) continue;
        directories.add(path.join(parent, child.name));
      }
    }
    return [...directories].sort();
  }

  const nodeModulesRoots = [path.join(ROOT, 'node_modules')];
  for (const workspace of workspaceDirectories()) {
    nodeModulesRoots.push(path.join(workspace, 'node_modules'));
  }
  for (const nodeModulesRoot of nodeModulesRoots) {
    if (existsSync(nodeModulesRoot)) walkNodeModules(nodeModulesRoot);
  }

  const packages = [...packageMap.values()].sort((left, right) => {
    const byName = left.name.localeCompare(right.name);
    return byName !== 0 ? byName : left.version.localeCompare(right.version);
  });

  return {packages, ...state};
}

export function evaluateLicenses(packages, allowlist) {
  const accepted = [];
  const selections = [];
  const blocking = [];
  const metadataWarnings = [];
  const requiredNotices = [];
  let allowedCount = 0;

  for (const pkg of packages) {
    const expression = pkg.expression;
    if (pkg.licenseSource === 'license-file') {
      metadataWarnings.push({
        name: pkg.name,
        version: pkg.version,
        metadataLicense: pkg.metadataExpression || '(missing)',
        license: expression,
        file: pkg.licenseFile,
      });
      requiredNotices.push({kind: 'package', value: pkg.name});
    }
    const blockedRule = allowlist.blockedPackages.find((rule) =>
      ruleMatchesPackage(rule, pkg.name),
    );

    if (!expression) {
      blocking.push({
        name: pkg.name,
        version: pkg.version,
        license: '(missing)',
        disallowed: ['(missing)'],
        uncovered: ['(missing)'],
        reason: blockedRule?.reason ?? 'no license field',
      });
      continue;
    }

    let leaves;
    try {
      leaves = parseLicenseExpression(expression);
    } catch {
      blocking.push({
        name: pkg.name,
        version: pkg.version,
        license: expression,
        disallowed: ['(unparseable SPDX expression)'],
        uncovered: ['(unparseable SPDX expression)'],
        reason: blockedRule?.reason ?? 'unparseable SPDX license expression',
      });
      continue;
    }

    const disallowed = [
      ...new Set(leaves.filter((license) => !allowlist.allowed.has(license.toLowerCase()))),
    ];

    if (blockedRule) {
      blocking.push({
        name: pkg.name,
        version: pkg.version,
        license: expression,
        disallowed,
        uncovered: disallowed,
        reason: blockedRule.reason,
      });
      continue;
    }

    const selection = allowlist.licenseSelections?.find(
      (rule) =>
        rule.package === pkg.name &&
        (rule.version === null || rule.version === pkg.version) &&
        rule.expression.replace(/\s+/g, ' ') === expression.replace(/\s+/g, ' '),
    );
    if (selection) {
      const selectedLeaf = leaves.find(
        (license) => license.toLowerCase() === selection.selected.toLowerCase(),
      );
      if (selectedLeaf === undefined) {
        blocking.push({
          name: pkg.name,
          version: pkg.version,
          license: expression,
          disallowed: [selection.selected],
          uncovered: [selection.selected],
          reason: `selected license ${selection.selected} is not one of the expression branches`,
        });
        continue;
      }
      if (!allowlist.allowed.has(selection.selected.toLowerCase())) {
        blocking.push({
          name: pkg.name,
          version: pkg.version,
          license: expression,
          disallowed: [selection.selected],
          uncovered: [selection.selected],
          reason: `selected license ${selection.selected} is not in the allowlist`,
        });
        continue;
      }
      allowedCount += 1;
      selections.push({
        name: pkg.name,
        version: pkg.version,
        license: expression,
        selected: selection.selected,
        reason: selection.reason,
      });
      continue;
    }


    if (disallowed.length === 0) {
      allowedCount += 1;
      continue;
    }

    const matched = [];
    const uncovered = [];
    const pending = [];
    for (const license of disallowed) {
      const scoped = allowlist.acceptedExceptions.find(
        (rule) =>
          rule.license.toLowerCase() === license.toLowerCase() &&
          ruleMatchesPackage(rule, pkg.name),
      );
      if (scoped === undefined) {
        uncovered.push(license);
      } else if (scoped.blocking) {
        // legal-pending is never clearance; surface it as blocking evidence.
        pending.push({license, exception: scoped});
        uncovered.push(license);
      } else {
        matched.push({license, exception: scoped});
      }
    }

    if (uncovered.length === 0 && matched.length > 0) {
      const exceptions = [];
      for (const item of matched) {
        if (
          !exceptions.some(
            (entry) =>
              entry.license.toLowerCase() === item.license.toLowerCase() &&
              entry.status === item.exception.status &&
              entry.reason === item.exception.reason,
          )
        ) {
          exceptions.push({
            license: item.license,
            status: item.exception.status,
            reason: item.exception.reason,
            approvedBy: item.exception.approvedBy,
            approvedAt: item.exception.approvedAt,
            note: item.exception.note,
          });
        }
      }
      accepted.push({
        name: pkg.name,
        version: pkg.version,
        license: expression,
        exceptions,
      });
      for (const exception of exceptions) {
        requiredNotices.push({kind: 'license', value: exception.license});
      }
    } else {
      const pendingReason = pending.length > 0
        ? `legal review is pending for ${pending.map((item) => item.license).join(', ')}`
        : null;
      blocking.push({
        name: pkg.name,
        version: pkg.version,
        license: expression,
        disallowed,
        uncovered,
        reason:
          pendingReason ??
          (uncovered.length > 0
            ? 'license is not allowlisted or covered by an accepted exception'
            : 'accepted exception did not cover every disallowed license'),
      });
    }
  }

  return {
    checked: packages.length,
    allowedCount,
    accepted,
    selections,
    blocking,
    metadataWarnings,
    requiredNotices,
  };
}

export function checkThirdPartyNotices(requiredNotices) {
  const unique = new Map();
  for (const notice of requiredNotices) {
    unique.set(`${notice.kind}:${notice.value}`, notice);
  }
  const required = [...unique.values()];
  const file = path.join(ROOT, 'THIRD_PARTY_NOTICES.md');
  if (!existsSync(file)) {
    return {
      ok: required.length === 0,
      missing: required,
      detail:
        required.length === 0
          ? null
          : 'THIRD_PARTY_NOTICES.md is missing',
    };
  }
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return {ok: false, missing: required, detail: 'THIRD_PARTY_NOTICES.md is unreadable'};
  }
  const missing = required.filter((notice) => !text.includes(notice.value));
  return {
    ok: missing.length === 0,
    missing,
    detail: missing.length === 0 ? null : 'required third-party notices are missing',
  };
}

function printAudit(audit) {
  console.log('Dependency audit (production and dev)');
  if (!audit.counts) {
    console.log(`  FAIL: npm audit unavailable: ${audit.detail}`);
    return;
  }
  console.log(`  total: ${audit.total}`);
  console.log(
    `  ${SEVERITY_ORDER.map((severity) => `${severity}: ${audit.counts[severity]}`).join(', ')}`,
  );
  if (audit.entries.length === 0) {
    console.log('  OK: no high or critical vulnerabilities');
    return;
  }
  for (const entry of audit.entries) {
    const advisories = entry.advisories.length > 0 ? `: ${entry.advisories.join('; ')}` : '';
    console.log(`  ${entry.severity}: ${entry.name}${advisories}`);
  }
  const warnings = audit.counts.low + audit.counts.moderate;
  if (!audit.highOrCritical) {
    console.log(
      `  OK: no high or critical vulnerabilities${warnings > 0 ? ` (${warnings} low/moderate warning(s))` : ''}`,
    );
  } else {
    console.log(`  FAIL: ${audit.detail}`);
  }
}

function printLicenses(inventory, licenseResult) {
  console.log('License inventory');
  const details = [`checked ${licenseResult.checked} installed package(s)`];
  if (inventory.skippedLinks > 0) {
    details.push(`${inventory.skippedLinks} workspace link(s) skipped`);
  }
  console.log(`  ${details.join('; ')}`);
  console.log(`  strict allowlist: ${licenseResult.allowedCount} package(s)`);

  if (licenseResult.selections.length > 0) {
    console.log(
      `  explicit license selections: ${licenseResult.selections.length} package(s)`,
    );
    for (const entry of licenseResult.selections) {
      const name = safePackageName(entry.name);
      const version = safeLabel(entry.version, 80);
      const license = safeLabel(entry.license, 200);
      const selected = safeLabel(entry.selected, 80);
      const reason = safeLabel(entry.reason, 200);
      console.log(`    ${name}@${version}: ${license} -> ${selected} [${reason}]`);
    }
  }

  if (licenseResult.accepted.length > 0) {
    console.log(
      `  accepted-risk exceptions: ${licenseResult.accepted.length} package(s) (explicitly approved, non-blocking)`,
    );
    for (const entry of licenseResult.accepted) {
      const name = safePackageName(entry.name);
      const version = safeLabel(entry.version, 80);
      const license = safeLabel(entry.license, 200);
      const exceptionDetails = entry.exceptions
        .map((exception) => {
          const exceptionLicense = safeLabel(exception.license, 80);
          const status = safeLabel(exception.status, 60);
          const reason = safeLabel(exception.reason, 200);
          const approval = exception.approvedBy
            ? `; approved by ${safeLabel(exception.approvedBy, 80)} on ${safeLabel(exception.approvedAt, 40)}`
            : '';
          const note = exception.note ? `; ${safeLabel(exception.note, 200)}` : '';
          return `${exceptionLicense} [${status}${approval}${note}: ${reason}]`;
        })
        .join('; ');
      const details = exceptionDetails ? ` - ${exceptionDetails}` : '';
      console.log(`    ${name}@${version}: ${license}${details}`);
    }
  }

  if (licenseResult.metadataWarnings.length > 0) {
    console.log(
      `  metadata warnings: ${licenseResult.metadataWarnings.length} package(s) resolved from a shipped license file`,
    );
    for (const warning of licenseResult.metadataWarnings) {
      const name = safePackageName(warning.name);
      const version = safeLabel(warning.version, 80);
      const metadata = safeLabel(warning.metadataLicense, 80);
      const license = safeLabel(warning.license, 80);
      const file = safeLabel(warning.file, 80);
      console.log(
        `    ${name}@${version}: package.json says ${metadata}; ${file} grants ${license}`,
      );
    }
  }

  if (licenseResult.blocking.length > 0) {
    console.log(`  blocking violations: ${licenseResult.blocking.length} package(s)`);
    for (const violation of licenseResult.blocking) {
      const name = safePackageName(violation.name);
      const version = safeLabel(violation.version, 80);
      const license = safeLabel(violation.license, 200);
      const uncovered =
        violation.uncovered && violation.uncovered.length > 0
          ? ` (uncovered: ${violation.uncovered.map((item) => safeLabel(item, 80)).join(', ')})`
          : '';
      const reason = violation.reason ? ` [${safeLabel(violation.reason, 240)}]` : '';
      console.log(`    ${name}@${version}: ${license}${uncovered}${reason}`);
    }
  }

  if (inventory.metadataErrors > 0 || inventory.readErrors > 0) {
    console.log(
      `  FAIL: ${inventory.metadataErrors} unreadable package manifest(s), ${inventory.readErrors} unreadable package entries`,
    );
  }
  if (
    licenseResult.blocking.length === 0 &&
    inventory.metadataErrors === 0 &&
    inventory.readErrors === 0
  ) {
    console.log('  OK: no blocking license violations');
  }
}

function main() {
  let allowlist;
  try {
    allowlist = readAllowlist();
  } catch (error) {
    console.log('Dependency and license release checks');
    console.log('');
    console.log(`  FAIL: ${safeLabel(error instanceof Error ? error.message : error)}`);
    console.log('');
    console.log('Result: FAIL - license allowlist unavailable');
    process.exitCode = 1;
    return;
  }

  console.log('Dependency and license release checks');
  console.log('');

  console.log('Manifests');
  const manifests = checkManifests();
  if (manifests.ok) {
    if (manifests.allowlisted.length === 0) {
      console.log(
        `  OK: dependency manifests and lockfiles are unchanged from ${safeLabel(manifests.baseSource, 60)}`,
      );
    } else {
      console.log(
        `  OK: ${manifests.allowlisted.length} reviewed intentional manifest delta(s) verified against ${safeLabel(manifests.baseSource, 60)}`,
      );
      for (const entry of manifests.allowlisted) {
        console.log(`    ${safeLabel(entry.file, 120)}: ${safeLabel(entry.reason, 200)}`);
      }
    }
  } else {
    console.log(`  FAIL: ${manifests.detail}`);
  }
  console.log('');

  const audit = runAudit();
  printAudit(audit);
  console.log('');

  const inventory = collectInstalledPackages();
  const licenseResult = evaluateLicenses(inventory.packages, allowlist);
  printLicenses(inventory, licenseResult);
  console.log('');

  const notices = checkThirdPartyNotices(licenseResult.requiredNotices);
  console.log('Third-party notices');
  if (notices.ok) {
    console.log('  OK: required notices are present in THIRD_PARTY_NOTICES.md');
  } else {
    console.log(`  FAIL: ${notices.detail}`);
    for (const missing of notices.missing) {
      console.log(`    ${safeLabel(missing.kind, 20)}: ${safeLabel(missing.value, 120)}`);
    }
  }
  console.log('');

  const auditOk = Boolean(audit.counts) && !audit.highOrCritical;
  const inventoryOk = inventory.metadataErrors === 0 && inventory.readErrors === 0;
  const pass =
    manifests.ok &&
    auditOk &&
    inventoryOk &&
    licenseResult.blocking.length === 0 &&
    notices.ok;

  const failures = [];
  if (!manifests.ok) failures.push('manifest changes');
  if (!auditOk) failures.push(audit.counts ? 'high/critical vulnerabilities' : 'npm audit unavailable');
  if (!inventoryOk) failures.push('unreadable package metadata');
  if (licenseResult.blocking.length > 0) {
    failures.push(`${licenseResult.blocking.length} blocking license violation(s)`);
  }
  if (!notices.ok) failures.push('missing third-party notices');

  const summary = [
    `manifests ${manifests.ok ? (manifests.allowlisted.length > 0 ? 'reviewed' : 'unchanged') : 'changed'}`,
    audit.counts
      ? `${audit.counts.high + audit.counts.critical} high/critical vulnerabilities`
      : 'npm audit unavailable',
    `${licenseResult.blocking.length} blocking license violation(s)`,
    `${licenseResult.accepted.length} accepted-risk exception(s)`,
    `${licenseResult.metadataWarnings.length} license-file resolution(s)`,
  ].join(', ');

  if (pass) {
    const warnings = audit.counts.low + audit.counts.moderate;
    const warningText = warnings > 0 ? `, ${warnings} low/moderate warning(s)` : '';
    console.log(`Result: PASS (${summary}${warningText})`);
    process.exitCode = 0;
  } else {
    console.log(`Result: FAIL (${failures.join('; ')})`);
    console.log(`Summary: ${summary}`);
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();
