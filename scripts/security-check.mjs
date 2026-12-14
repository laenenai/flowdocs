#!/usr/bin/env node
/**
 * Supply-chain security gate: `npm run security:check`.
 *
 * Stages, in order, each one fail-closed:
 * 1. `npm audit --audit-level=high` — the raw npm advisory gate; npm itself
 *    decides the exit code, so no severity logic is reimplemented here.
 * 2. `scripts/tree-security-release-checks.mjs` — the existing release gate
 *    (manifest deltas, npm audit parsed per severity, installed-package
 *    licenses, third-party notices). Reused wholesale via a subprocess so
 *    none of its logic is duplicated.
 * 3. `cargo audit` and `cargo deny check` — only when
 *    `packages/pdfium-wasm/Cargo.lock` exists, so trees without the Rust
 *    crate do not fail on a missing Rust project. When the lockfile exists
 *    but cargo (or its subcommands) cannot run, the gate fails closed.
 *
 * Output is limited to stage results, exit codes, and advisory titles; the
 * release-checks script prints its own structured inventory. `--self-test`
 * runs this gate's offline self-tests (scripts/security-check.test.mjs).
 */
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const CARGO_MANIFEST_DIR = 'packages/pdfium-wasm';
export const CARGO_LOCK_RELATIVE_PATH = path.join(CARGO_MANIFEST_DIR, 'Cargo.lock');
export const TEST_FILE = path.join('scripts', 'security-check.test.mjs');

const AUDIT_TIMEOUT_MS = 120_000;
const RELEASE_CHECKS_TIMEOUT_MS = 300_000;
const CARGO_TIMEOUT_MS = 240_000;
const MAX_BUFFER = 64 * 1024 * 1024;

export function cargoLockExists(root = ROOT) {
  return existsSync(path.join(root, CARGO_LOCK_RELATIVE_PATH));
}

function safeLabel(value, maxLength = 200) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const home = process.env.HOME;
  const clipped = home ? text.split(home).join('<home>') : text;
  return (clipped.length > maxLength ? `${clipped.slice(0, maxLength - 3)}...` : clipped) || '(none)';
}

function spawnStatusDetail(result, command) {
  if (result.error) {
    return `${command} could not start (${result.error.code ?? 'spawn error'})`;
  }
  if (result.signal) {
    return `${command} terminated by ${result.signal}`;
  }
  const stderr = String(result.stderr ?? '');
  const networkCode = /\b(E[A-Z][A-Z0-9_]+)\b/.exec(stderr);
  if (networkCode) {
    return `${command} exited ${result.status ?? 'unknown'} (registry/network ${networkCode[1]})`;
  }
  return `${command} exited ${result.status ?? 'unknown'}`;
}

function echoThrough(log, text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed) log(trimmed);
}

/**
 * Stage 1: the raw npm advisory gate. `--audit-level=high` makes npm exit
 * nonzero exactly when a high or critical advisory is reachable, so this
 * stage adds no threshold logic of its own.
 */
export function runNpmAuditGate(root, log) {
  const result = spawnSync('npm', ['audit', '--audit-level=high'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: AUDIT_TIMEOUT_MS,
  });
  echoThrough(log, result.stdout);
  echoThrough(log, result.stderr);
  const ok = !result.error && !result.signal && result.status === 0;
  return {
    name: 'npm audit --audit-level=high',
    ran: true,
    ok,
    detail: ok
      ? 'no advisories at high or above'
      : `${spawnStatusDetail(result, 'npm audit')} — see the report above; do not silence findings, fix or accept them in review`,
  };
}

/**
 * Stage 2: the existing release gate, reused as a subprocess. Its own output
 * (manifests, parsed audit counts, license inventory, notices) is echoed
 * verbatim; its exit code decides the stage.
 */
export function runReleaseChecksScript(root, log) {
  const script = path.join(root, 'scripts', 'tree-security-release-checks.mjs');
  const result = spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: RELEASE_CHECKS_TIMEOUT_MS,
  });
  echoThrough(log, result.stdout);
  echoThrough(log, result.stderr);
  const ok = !result.error && !result.signal && result.status === 0;
  return {
    name: 'existing release checks',
    ran: true,
    ok,
    detail: ok
      ? 'manifests, audit, licenses, and third-party notices are clean'
      : `${spawnStatusDetail(result, 'release checks')} — the release gate above names the exact finding`,
  };
}

export function spawnCargoSync(args, cwd) {
  return spawnSync('cargo', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: CARGO_TIMEOUT_MS,
  });
}

/**
 * Stage 3: the Rust supply-chain gates. Skipped only when the pinned
 * `packages/pdfium-wasm/Cargo.lock` is absent; once it exists the stage
 * fails closed on a missing cargo, a failed `cargo audit`, or a failed
 * `cargo deny --config deny.toml check`.
 */
export function runCargoSupplyChainGates(root, spawnCargo = spawnCargoSync) {
  if (!cargoLockExists(root)) {
    return {
      name: 'cargo supply chain',
      ran: false,
      ok: true,
      detail: `skipped: ${CARGO_LOCK_RELATIVE_PATH} is absent (no Rust project)`,
    };
  }
  const crateDir = path.join(root, CARGO_MANIFEST_DIR);
  const denyConfig = path.join(root, 'deny.toml');

  const audit = spawnCargo(['audit'], crateDir);
  if (audit.error || audit.signal || audit.status !== 0) {
    const detail = audit.error
      ? `cargo is not available (${audit.error.code ?? 'spawn error'}); install cargo-audit to audit the Rust crate`
      : audit.signal
        ? `cargo audit terminated by ${audit.signal}`
        : `cargo audit exited ${audit.status ?? 'unknown'} — report the RustSec advisory instead of ignoring it`;
    return {name: 'cargo supply chain', ran: true, ok: false, detail};
  }

  const deny = spawnCargo(['deny', '--config', denyConfig, 'check'], crateDir);
  if (deny.error || deny.signal || deny.status !== 0) {
    const detail = deny.error
      ? `cargo is not available (${deny.error.code ?? 'spawn error'}); install cargo-deny to check licenses, bans, and sources`
      : deny.signal
        ? `cargo deny check terminated by ${deny.signal}`
        : `cargo deny check exited ${deny.status ?? 'unknown'} — license, ban, advisory, or source policy violation`;
    return {name: 'cargo supply chain', ran: true, ok: false, detail};
  }

  return {
    name: 'cargo supply chain',
    ran: true,
    ok: true,
    detail: 'cargo audit and cargo deny check (deny.toml) passed',
  };
}

/**
 * Runs every stage and returns {status, stages, summary}. All inputs are
 * injectable so the offline self-tests can fake the audit, the release
 * checks, and the cargo subprocesses without any network access.
 */
export async function runSecurityCheck(options = {}) {
  const root = options.root ?? ROOT;
  const log = options.logger ?? (() => {});
  const runAuditGate = options.runAuditGate ?? (async (r) => runNpmAuditGate(r, log));
  const runReleaseChecks = options.runReleaseChecks ?? (async (r) => runReleaseChecksScript(r, log));
  const spawnCargo = options.spawnCargo ?? spawnCargoSync;

  const audit = normalizeStage(await runAuditGate(root), 'npm audit --audit-level=high');
  const release = normalizeStage(await runReleaseChecks(root), 'existing release checks');
  const cargo = normalizeStage(runCargoSupplyChainGates(root, spawnCargo), 'cargo supply chain');
  const stages = [audit, release, cargo];

  const status = stages.every((stage) => stage.ok) ? 0 : 1;
  const summary = stages.map((stage) => `${stage.name}: ${stage.detail}`).join('; ');
  return {status, stages, summary};
}

function normalizeStage(stage, fallbackName) {
  return {
    name: typeof stage?.name === 'string' && stage.name.trim() !== '' ? stage.name : fallbackName,
    ran: stage?.ran !== false,
    ok: Boolean(stage?.ok),
    detail: safeLabel(stage?.detail ?? '(no detail)'),
  };
}

function runSelfTest() {
  const result = spawnSync(process.execPath, ['--test', path.join(ROOT, TEST_FILE)], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`self-test could not start: ${result.error.code ?? 'spawn error'}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    runSelfTest();
    return;
  }

  console.log('Security supply-chain gate');
  console.log('');
  const result = await runSecurityCheck({logger: (line) => console.log(line)});
  console.log('');
  for (const stage of result.stages) {
    const label = stage.ran ? (stage.ok ? 'OK' : 'FAIL') : 'SKIP';
    console.log(`  ${label}  ${stage.name}: ${stage.detail}`);
  }
  console.log('');
  const failures = result.stages.filter((stage) => !stage.ok);
  if (failures.length === 0) {
    console.log('Result: PASS — audit, release checks, and cargo gates are clean');
    process.exitCode = 0;
  } else {
    console.log(`Result: FAIL — ${failures.map((stage) => stage.name).join('; ')}`);
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
