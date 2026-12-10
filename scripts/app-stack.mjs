#!/usr/bin/env node
// Shared lifecycle for the real app. All spawned commands get their own
// process group, so stopping a script also stops npm/go/Vite descendants.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {parse} from 'dotenv';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
// Internal probes and BFF dials use the IPv4 loopback the server binds by
// default. Browser/OIDC URLs deliberately stay on localhost.
export const INTERNAL_LOOPBACK_HOST = '127.0.0.1';
const APP_DIR = path.join(ROOT, 'apps/flowdoc-app');
const DEFAULT_APP_PORTS = {
  APP_API_PORT: 3000,
  APP_COLLAB_PORT: 1234,
  APP_WS_HEALTH_PORT: 1235,
  APP_BFF_PORT: 8088,
  APP_WEB_PORT: 5173,
};
const children = new Set();
let stopping = false;
let stoppingPromise = null;
let signalHandlersInstalled = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(label, chunk) {
  for (const line of chunk.toString().split(/\r?\n/)) {
    if (line !== '') console.log(`[${label}] ${line}`);
  }
}

function signalProcessGroup(child, signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }
}

function track(child) {
  children.add(child);
  child.once('exit', () => {
    children.delete(child);
  });
  return child;
}

async function stopProcess(child, timeoutMs = 10_000) {
  if (!child || !children.has(child)) return;
  signalProcessGroup(child, 'SIGTERM');
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      child.off('exit', finish);
      resolve();
    };
    const hardTimer = setTimeout(() => {
      signalProcessGroup(child, 'SIGKILL');
      // An exit event normally follows immediately. This bound also handles a
      // process which disappeared between the liveness check and the signal.
      setTimeout(finish, 1_000).unref();
    }, timeoutMs);
    hardTimer.unref();
    child.once('exit', finish);
  });
}

export async function stopAll() {
  if (stoppingPromise) return stoppingPromise;
  stopping = true;
  stoppingPromise = (async () => {
    const running = [...children];
    await Promise.all(running.map((child) => stopProcess(child)));
  })();
  return stoppingPromise;
}

export function installProcessCleanup() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      console.error(`\nReceived ${signal}; stopping app processes…`);
      void stopAll().finally(() => process.exit(code));
    });
  }
}

export function loadAppEnvironment(overrides = {}) {
  const file = path.join(ROOT, '.env.app');
  const example = path.join(ROOT, '.env.app.example');
  if (!fs.existsSync(file)) {
    fs.copyFileSync(example, file, fs.constants.COPYFILE_EXCL);
    console.log('Created .env.app from .env.app.example; adjust local overrides as needed.');
  }
  return {
    ...process.env,
    ...parse(fs.readFileSync(file)),
    ...overrides,
  };
}

function readPort(env, name) {
  const value = Number(env[name] ?? DEFAULT_APP_PORTS[name]);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name} must be an integer between 1 and 65535; received ${env[name]}`);
  }
  return value;
}

export function deriveAppDatabaseURL(databaseURL, databaseName = 'flowdoc_app') {
  const url = new URL(databaseURL);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function deriveAppEnvironment(overrides) {
  const configured = loadAppEnvironment(overrides);
  const ports = Object.fromEntries(
    Object.keys(DEFAULT_APP_PORTS).map((name) => [name, readPort(configured, name)]),
  );
  const apiPort = ports.APP_API_PORT;
  const collabPort = ports.APP_COLLAB_PORT;
  const wsHealthPort = ports.APP_WS_HEALTH_PORT;
  const bffPort = ports.APP_BFF_PORT;
  const webPort = ports.APP_WEB_PORT;
  const bffOrigin = `http://localhost:${bffPort}`;
  const appUrl = `http://localhost:${webPort}`;
  const appDatabaseURL = configured.APP_DATABASE_URL || deriveAppDatabaseURL(configured.DATABASE_URL);
  const derived = {
    ...Object.fromEntries(Object.entries(ports).map(([name, value]) => [name, String(value)])),
    APP_DATABASE_URL: appDatabaseURL,
    APP_AUTO_MIGRATE: 'true',
    APP_DB_MAX_CONNS: '4',
    // Internal probes/dials use the IPv4 loopback the server binds by
    // default. Browser-facing URLs stay on localhost for OIDC callbacks.
    API_UPSTREAM: `http://${INTERNAL_LOOPBACK_HOST}:${apiPort}`,
    COLLAB_URL: `ws://${INTERNAL_LOOPBACK_HOST}:${collabPort}`,
    BFF_ADDR: `:${bffPort}`,
    BFF_PUBLIC_URL: bffOrigin,
    FLOWDOC_ISSUER: bffOrigin,
    AUTH_ISSUER: bffOrigin,
    AUTH_JWKS_URL: `${bffOrigin}/.well-known/jwks.json`,
    OIDC_REDIRECT_URL: `${appUrl}/bff/callback`,
    CORS_ORIGIN: appUrl,
    BFF_ORIGIN: bffOrigin,
    WEB_PORT: String(webPort),
    API_PORT: String(apiPort),
    COLLAB_PORT: String(collabPort),
    WS_HEALTH_PORT: String(wsHealthPort),
  };
  return {
    env: {...configured, ...derived, ...overrides},
    ports,
    apiPort,
    collabPort,
    wsHealthPort,
    bffPort,
    webPort,
    appUrl,
    bffOrigin,
  };
}

async function portIsInUse(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host: INTERNAL_LOOPBACK_HOST, port});
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out checking whether port ${port} is available`));
    }, 1_000);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      if (error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}

export async function assertAppPortsFree(ports) {
  const occupied = [];
  for (const port of ports) {
    if (await portIsInUse(port)) occupied.push(port);
  }
  if (occupied.length > 0) {
    throw new Error(
      `Required app port${occupied.length === 1 ? '' : 's'} already in use: ${occupied.join(', ')}. ` +
      'Stop the other stack and rerun; app scripts never kill processes they do not own.',
    );
  }
}

function tcpProbe(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host, port});
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('connection timed out'));
    }, 1_500);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function parseDependencyUrl(label, raw) {
  try {
    return new URL(raw);
  } catch (error) {
    throw dependencyError(label, raw, new Error(`invalid URL: ${error.message}`));
  }
}

function endpoint(label, raw, fallbackPort) {
  const url = parseDependencyUrl(label, raw);
  return {
    host: url.hostname === 'localhost' ? INTERNAL_LOOPBACK_HOST : url.hostname,
    port: Number(url.port || fallbackPort),
  };
}

function dependencyError(label, location, error) {
  return new Error(
    `${label} is not ready at ${location}: ${error.message}. ` +
    'Start the local dependencies with `mise run up`.',
  );
}

function requiredEnv(env, name) {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name} is not configured. Start the local dependencies with \`mise run up\`.`,
    );
  }
  return value;
}

function localhostUrl(label, raw) {
  const url = parseDependencyUrl(label, raw);
  if (url.hostname === 'localhost') url.hostname = INTERNAL_LOOPBACK_HOST;
  return url;
}

async function probeTcpDependency(label, raw, fallbackPort) {
  const {host, port} = endpoint(label, raw, fallbackPort);
  try {
    await tcpProbe(host, port);
  } catch (error) {
    throw dependencyError(label, `${host}:${port}`, error);
  }
  console.log(`${label}: ready at ${host}:${port}`);
}

async function probeHttpDependency(label, url) {
  let response;
  try {
    response = await fetch(url, {signal: AbortSignal.timeout(2_000)});
  } catch (error) {
    throw dependencyError(label, url, error);
  }
  if (!response.ok) {
    throw dependencyError(label, url, new Error(`HTTP ${response.status}`));
  }
  console.log(`${label}: ready at ${url}`);
}

export async function checkDependencies(env) {
  await probeTcpDependency('Postgres', requiredEnv(env, 'DATABASE_URL'), 5432);
  await probeTcpDependency('App database', requiredEnv(env, 'APP_DATABASE_URL'), 5432);
  await probeTcpDependency('Redis', requiredEnv(env, 'REDIS_URL'), 6379);

  const issuer = requiredEnv(env, 'OIDC_ISSUER').replace(/\/+$/, '');
  const discovery = localhostUrl(
    'Dex discovery',
    `${issuer}/.well-known/openid-configuration`,
  );
  await probeHttpDependency('Dex discovery', discovery.toString());

  const openbao = requiredEnv(env, 'OPENBAO_ADDR').replace(/\/+$/, '');
  const openbaoHealth = localhostUrl('OpenBao', `${openbao}/v1/sys/health`);
  await probeHttpDependency('OpenBao', openbaoHealth.toString());

  await probeTcpDependency('S3', requiredEnv(env, 'S3_ENDPOINT'), 8333);
}

export function run(command, args, {cwd = ROOT, env = process.env, timeoutMs = 120_000} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: 'inherit',
    });
    track(child);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child, 'SIGTERM');
      setTimeout(() => signalProcessGroup(child, 'SIGKILL'), 5_000).unref();
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) resolve();
      else {
        reject(new Error(
          timedOut
            ? `${command} ${args.join(' ')} timed out after ${timeoutMs}ms`
            : `${command} ${args.join(' ')} exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
        ));
      }
    });
  });
}

function start(label, command, args, {cwd = ROOT, env, onExit} = {}) {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => log(label, chunk));
  child.stderr.on('data', (chunk) => log(label, chunk));
  track(child);
  child.once('exit', (code, signal) => {
    if (!stopping) {
      const message = `${label} exited unexpectedly with ${signal ? `signal ${signal}` : `code ${code}`}`;
      console.error(`[${label}] ${message}`);
      onExit?.(new Error(message));
    }
  });
  child.once('error', (error) => onExit?.(error));
  return child;
}

async function waitForHttp(url, label, {timeoutMs = 30_000, child} = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    if (stopping) throw new Error(`Stopped while waiting for ${label}`);
    if (child && !children.has(child)) throw new Error(`${label} exited before becoming ready`);
    try {
      const response = await fetch(url, {signal: AbortSignal.timeout(1_000)});
      if (response.ok) {
        console.log(`${label}: ready at ${url}`);
        return;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${label} at ${url} after ${timeoutMs}ms: ${lastError}`);
}

export async function waitForBffReadiness({
  bffOrigin,
  waitForHttp: wait = waitForHttp,
  child,
}) {
  await wait(`${bffOrigin}/healthz`, 'Go BFF', {child});
  await wait(`${bffOrigin}/.well-known/jwks.json`, 'Go BFF JWKS', {child});
}

export async function waitForAppReadiness({
  apiPort,
  wsHealthPort,
  bffOrigin,
  waitForHttp: wait = waitForHttp,
  child,
  children = {},
  startBff,
}) {
  const apiChild = children.api ?? child;
  await wait(`http://${INTERNAL_LOOPBACK_HOST}:${apiPort}/api/health`, 'Node API', {
    timeoutMs: 60_000,
    child: apiChild,
  });
  // The BFF is spawned only after the API is healthy. Callers that already
  // spawned it pass `children.bff`; the app stack passes `startBff` so this
  // single gate also owns the required start order.
  const bffChild = startBff === undefined
    ? children.bff ?? child
    : await startBff();
  await waitForBffReadiness({bffOrigin, waitForHttp: wait, child: bffChild});
  await wait(`http://${INTERNAL_LOOPBACK_HOST}:${wsHealthPort}/ws/ready`, 'Collaboration readiness', {
    child: apiChild,
  });
}

/**
 * Spawn and gate the host-side app processes. Exported with injectable
 * `start`/`waitForHttp` seams so the production startup order is the code
 * under test.
 */
export async function startAppChildren({
  env,
  ports,
  bffOrigin,
  appUrl,
  onExit,
  start: startChild = start,
  waitForHttp: wait = waitForHttp,
}) {
  const running = new Map();
  const spawnChild = (label, command, args, options = {}) => {
    const child = startChild(label, command, args, {...options, onExit});
    running.set(label, child);
    return child;
  };

  const server = spawnChild('server', 'npm', ['run', 'dev:server'], {env});
  const spawnBff = () =>
    spawnChild('bff', 'go', ['run', './cmd/flowdoc'], {cwd: APP_DIR, env});
  await waitForAppReadiness({
    apiPort: ports.APP_API_PORT,
    wsHealthPort: ports.APP_WS_HEALTH_PORT,
    bffOrigin,
    waitForHttp: wait,
    children: {api: server},
    startBff: spawnBff,
  });

  const startBff = async () => {
    const restarted = spawnBff();
    await waitForBffReadiness({bffOrigin, waitForHttp: wait, child: restarted});
    return restarted;
  };

  // The isolated stack allocates its own free ports, so a developer's dev
  // server for the same project must not block the proof. Vite's command lock
  // is per project directory, not per port; bypass it for this owned instance.
  const vite = spawnChild(
    'web',
    'npm',
    ['run', 'dev', '-w', '@flowdoc/app-web', '--', '--bypass-lock'],
    {env},
  );
  await wait(appUrl, 'Vite app', {child: vite});

  const stopBff = async () => {
    const current = running.get('bff');
    if (!current || !children.has(current)) throw new Error('The Go BFF is not running');
    // Suppress the unexpected-exit hook for this deliberate test restart.
    current.removeAllListeners('exit');
    track(current);
    await stopProcess(current);
  };

  return {running, startBff, stopBff};
}

export async function startAppStack(overrides = {}, options = {}) {
  return startAppStackFrom(deriveAppEnvironment(overrides), options);
}

export async function startAppStackFrom(
  {env, ports, collabPort, bffOrigin, appUrl},
  {
    onUnexpectedExit,
    assertPortsFree = assertAppPortsFree,
    checkDependencies: check = checkDependencies,
    runCommand = run,
    startChildren = startAppChildren,
    installCleanup = installProcessCleanup,
    cleanup = stopAll,
  } = {},
) {
  installCleanup();
  let ready = false;
  const fail = (error) => {
    if (ready) onUnexpectedExit?.(error);
  };

  try {
    await assertPortsFree(Object.values(ports));
    await check(env);
    await runCommand('node', ['scripts/app-db.mjs', 'ensure'], {env});
    // Reuse an already-running Dex when its configured discovery endpoint
    // answers. The default Dex issuer and its redirect URIs are bound to
    // port 5556, so a second default instance cannot share them. Isolated
    // stacks (including the browser proofs) bring up their own Dex on a free
    // port with a generated config and matching redirect URIs; this probe
    // then reuses it without touching the default container.
    const dexIssuer = requiredEnv(env, 'OIDC_ISSUER').replace(/\/+$/, '');
    const dexDiscoveryUrl = `${dexIssuer}/.well-known/openid-configuration`;
    let dexReady = false;
    try {
      const discovery = await fetch(dexDiscoveryUrl, {
        signal: AbortSignal.timeout(1_500),
      });
      dexReady = discovery.ok;
    } catch {
      dexReady = false;
    }
    if (dexReady) {
      console.log(`Dex discovery: reusing the running instance at ${dexIssuer}`);
    } else {
      await run('docker', ['compose', '--profile', 'app', 'up', '-d', '--force-recreate', 'dex'], {env});
      await waitForHttp(dexDiscoveryUrl, 'Dex discovery');
    }
    await runCommand('npm', ['run', 'db:migrate'], {env});

    const {running, startBff, stopBff} = await startChildren({
      env,
      ports,
      bffOrigin,
      appUrl,
      onExit: fail,
    });

    ready = true;
    return {appUrl, collabPort, bffOrigin, env, startBff, stopBff, running, stopAll};
  } catch (error) {
    await cleanup();
    throw error;
  }
}
