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
  const derived = {
    ...Object.fromEntries(Object.entries(ports).map(([name, value]) => [name, String(value)])),
    API_UPSTREAM: `http://localhost:${apiPort}`,
    COLLAB_URL: `ws://localhost:${collabPort}`,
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
    const socket = net.createConnection({host: 'localhost', port});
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

function endpoint(raw, fallbackPort) {
  const url = new URL(raw);
  return {
    host: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname,
    port: Number(url.port || fallbackPort),
  };
}

async function checkDependencies(env) {
  for (const [label, raw, fallbackPort] of [
    ['Postgres', env.DATABASE_URL, 5432],
    ['Redis', env.REDIS_URL, 6379],
  ]) {
    const {host, port} = endpoint(raw, fallbackPort);
    try {
      await tcpProbe(host, port);
    } catch (error) {
      throw new Error(
        `${label} is not ready at ${host}:${port}: ${error.message}. ` +
        'Start the showcase Postgres/Redis services first; app:dev does not start the compose db or redis services.',
      );
    }
    console.log(`${label}: ready at ${host}:${port}`);
  }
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

export async function startAppStack(overrides = {}, {onUnexpectedExit} = {}) {
  installProcessCleanup();
  const {
    env,
    ports,
    collabPort,
    bffOrigin,
    appUrl,
  } = deriveAppEnvironment(overrides);
  const running = new Map();
  let ready = false;
  const fail = (error) => {
    if (ready) onUnexpectedExit?.(error);
  };

  try {
    await assertAppPortsFree(Object.values(ports));
    await checkDependencies(env);
    // Reuse an already-running Dex when its discovery endpoint answers. The
    // Dex issuer and its registered redirect URIs are bound to port 5556, so
    // a second isolated instance cannot share them; recreating the container
    // would also disturb another worktree's stack. When none is running, the
    // stack starts its own.
    let dexReady = false;
    try {
      const discovery = await fetch(
        'http://localhost:5556/dex/.well-known/openid-configuration',
        {signal: AbortSignal.timeout(1_500)},
      );
      dexReady = discovery.ok;
    } catch {
      dexReady = false;
    }
    if (dexReady) {
      console.log('Dex discovery: reusing the running instance at http://localhost:5556/dex');
    } else {
      await run('docker', ['compose', '--profile', 'app', 'up', '-d', '--force-recreate', 'dex'], {env});
      await waitForHttp(
        'http://localhost:5556/dex/.well-known/openid-configuration',
        'Dex discovery',
      );
    }
    await run('npm', ['run', 'db:migrate'], {env});

    try {
      await run(
        'npm',
        ['run', 'templates:publish', '--', 'templates/vendor-policy/1.0.0.yaml', '--scope', 'deployment'],
        {env},
      );
    } catch (error) {
      if (stopping) throw error;
      console.warn(`[stack] template publish failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    const server = start('server', 'npm', ['run', 'dev:server'], {env, onExit: fail});
    running.set('server', server);
    await waitForHttp(`http://localhost:${ports.APP_API_PORT}/api/health`, 'Node API', {
      timeoutMs: 60_000,
      child: server,
    });
    await waitForHttp(`http://localhost:${ports.APP_WS_HEALTH_PORT}/ws/ready`, 'Collaboration readiness', {
      child: server,
    });

    const startBff = async () => {
      const bff = start('bff', 'go', ['run', './cmd/flowdoc'], {
        cwd: APP_DIR,
        env,
        onExit: fail,
      });
      running.set('bff', bff);
      await waitForHttp(`${bffOrigin}/healthz`, 'Go BFF', {child: bff});
      return bff;
    };
    await startBff();

    const vite = start('web', 'npm', ['run', 'dev', '-w', '@flowdoc/app-web'], {
      env,
      onExit: fail,
    });
    running.set('web', vite);
    await waitForHttp(appUrl, 'Vite app', {child: vite});

    const stopBff = async () => {
      const bff = running.get('bff');
      if (!bff || !children.has(bff)) throw new Error('The Go BFF is not running');
      // Suppress the unexpected-exit hook for this deliberate test restart.
      bff.removeAllListeners('exit');
      track(bff);
      await stopProcess(bff);
    };

    ready = true;
    return {appUrl, collabPort, bffOrigin, env, startBff, stopBff, running, stopAll};
  } catch (error) {
    await stopAll();
    throw error;
  }
}
