#!/usr/bin/env node
/**
 * Load harness for the multi-instance deployment (Task 16).
 *
 * `npm run test:load` brings up the three-instance stack from
 * docker-compose.multi.yml (project flowdoc-load), then drives it with a
 * pool of worker_threads so the load generator itself is never the
 * bottleneck:
 *
 *   - 500 Hocuspocus clients (LOAD_CLIENTS), one Y.Doc per client, spread
 *     round-robin across the three instances;
 *   - a hot document with 50 clients (LOAD_HOT_DOC_CLIENTS), every client
 *     editing its own paragraph (a Y.Text in a shared Y.Map);
 *   - the other 450 clients in 45 documents of 10 clients each, with the
 *     first 2 per document actively typing (~20% of the fleet, per the
 *     spec's capacity target);
 *   - connections ramp over 60s (LOAD_RAMP_SECONDS), then a 2-minute
 *     steady-state window (LOAD_STEADY_SECONDS);
 *   - every edit appends a marker `w<worker>c<client>@<send-epoch-ms>`; each
 *     receiving client measures receive-time minus the marker's embedded
 *     send time (same host clock), recorded separately for same-instance
 *     and cross-instance pairs;
 *   - the main thread probes /api/ready on every instance once per second
 *     (API latency SLO) and samples `docker stats --no-stream --format
 *     json` every 5s (CPU / memory per instance).
 *
 * SLO gates (docs/superpowers/specs/2026-12-06-multi-instance-deployment-design.md):
 *   - update propagation, same DC, p95 <= 250ms (covers cross-instance
 *     pairs; the 500ms cross-DC row does not apply to the single-DC local
 *     stack and is reported as N/A);
 *   - API latency p95 <= 300ms, p99 <= 1s;
 *   - connection errors: none (no failure is injected in this mode — a
 *     drop here means the stack or the generator dropped the ball).
 *     Drops, connect failures, auth failures, max-attempts-failed, and
 *     ANY recorded close frame all count against this gate;
 *   - generator integrity: every worker thread must report its stats
 *     (a crashed or truncated worker fails the run instead of silently
 *     dropping its numbers) and the full LOAD_CLIENTS target must be
 *     connected and synced;
 *   - memory: no unbounded growth — gated at <= 256MiB growth per
 *     instance over the steady window (the spec's 2-hour soak owns the
 *     long-run claim; this 2-minute window still catches runaway leaks.
 *     The soak itself IS runnable with LOAD_STEADY_SECONDS=7200 — a
 *     multi-hour run that must be recorded wherever it is executed);
 *   - reconnect p95/p99 (10s/30s) is N/A here: no instance failure is
 *     injected. scripts/chaos-multi-instance.mjs kill-instance asserts it.
 *
 * The report is printed as JSON; exit code 0 only when every gate passes.
 * If the host cannot sustain the full 500-client target, run with e.g.
 * LOAD_CLIENTS=200 — the report records target vs actual and the gap.
 *
 * Profiles (review I9 — the spec's load matrix, made runnable):
 *
 *   full (default)       three instances, 500 clients.
 *   N-1                  LOAD_SKIP_INSTANCES=server-2 — the stack boots
 *                        WITHOUT that instance (--scale <svc>=0) and the
 *                        FULL client target runs on the remaining
 *                        instances: the degraded-capacity measurement the
 *                        spec's "repeat with one instance down" row asks
 *                        for.
 *   staging / cross-DC   LOAD_BASE_URLS="api=...,ws=...,health=...;..." —
 *                        no local stack is booted; the generator targets
 *                        the given instances (a staging cluster spanning
 *                        DCs). Without docker access the per-instance
 *                        memory gate is NOT EVALUATED and the run exits 2
 *                        (done-with-unevaluated-gates) instead of 0 — a
 *                        cross-DC pass can only be recorded where the
 *                        memory evidence can be gathered, never faked.
 */
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {hostname, cpus} from 'node:os';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from 'node:worker_threads';

import {createTokenIssuer} from './lib/token-issuer.mjs';
import {ownerToken, writeAuthOverride} from './lib/harness-auth.mjs';
import {remoteAuthToken} from './lib/remote-auth.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const COMPOSE_PROJECT = 'flowdoc-load';
const COMPOSE_FILE = 'docker-compose.multi.yml';
const AUTH_OVERRIDE = path.join(ROOT, '.superpowers', `load-collab-auth-${process.pid}.yml`);
const SHARED_MAP = 'paragraphs';

// Remote staging targets a cluster that never saw our generated public key,
// so it must be given an externally minted token. Local self-contained runs
// keep the per-run issuer. Worker threads import this module too; only the
// main thread owns the Compose override and the issuer handed to its workers.
const IS_STAGING = (process.env.LOAD_BASE_URLS ?? '').trim() !== '';
let issuer;
let setupToken;
if (isMainThread) {
  if (IS_STAGING) {
    setupToken = remoteAuthToken(process.env, 'LOAD');
  } else {
    issuer = await createTokenIssuer({audience: 'flowdoc-load'});
    setupToken = await ownerToken(issuer);
    writeAuthOverride(AUTH_OVERRIDE, issuer);
  }
  process.once('exit', () => issuer?.cleanup());
}

const TARGET_CLIENTS = Number(process.env.LOAD_CLIENTS ?? 500);
const TARGET_HOT_DOC_CLIENTS = Number(process.env.LOAD_HOT_DOC_CLIENTS ?? 50);
const RAMP_SECONDS = Number(process.env.LOAD_RAMP_SECONDS ?? 60);
const STEADY_SECONDS = Number(process.env.LOAD_STEADY_SECONDS ?? 120);
const OTHER_DOC_CLIENTS = 10;
const OTHER_DOC_WRITERS = 2; // ~20% actively typing, per the spec target
const MAX_WORKERS = Number(process.env.LOAD_WORKERS ?? 8);
// Samples older than this are excluded from percentiles (they would only
// come from an initial sync replaying old markers) and counted separately.
const SAMPLE_STALENESS_MS = 5_000;
const MEM_GROWTH_LIMIT_MIB = 256;

const ALL_INSTANCES = [
  {
    name: 'server-1',
    api: 'http://127.0.0.1:3001',
    ws: 'ws://127.0.0.1:1234',
    wsHealth: 'http://127.0.0.1:1235',
  },
  {
    name: 'server-2',
    api: 'http://127.0.0.1:3002',
    ws: 'ws://127.0.0.1:1236',
    wsHealth: 'http://127.0.0.1:1237',
  },
  {
    name: 'server-3',
    api: 'http://127.0.0.1:3003',
    ws: 'ws://127.0.0.1:1238',
    wsHealth: 'http://127.0.0.1:1239',
  },
];

/** The N-1 profile: instances the local stack must boot WITHOUT. */
const SKIP_INSTANCES = (process.env.LOAD_SKIP_INSTANCES ?? '')
  .split(',')
  .map((name) => name.trim())
  .filter((name) => name !== '');
for (const name of SKIP_INSTANCES) {
  if (!ALL_INSTANCES.some((instance) => instance.name === name)) {
    throw new Error(
      `LOAD_SKIP_INSTANCES names an unknown instance: ${name} (known: ${ALL_INSTANCES.map((i) => i.name).join(', ')})`,
    );
  }
}

/** The staging/cross-DC seam: target a remote cluster instead of booting one. */
const STAGING_URLS = (process.env.LOAD_BASE_URLS ?? '').trim();
function parseStagingInstances(raw) {
  return raw
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map((item, index) => {
      const fields = Object.fromEntries(
        item
          .split(',')
          .map((field) => field.trim())
          .filter((field) => field !== '')
          .map((field) => {
            const [key, value] = field.split('=');
            return [key?.trim(), value?.trim()];
          }),
      );
      if (!fields.api || !fields.ws) {
        throw new Error(
          `LOAD_BASE_URLS item ${index + 1} is malformed (${item}); expected api=...,ws=...,health=...`,
        );
      }
      return {
        name: fields.name ?? `staging-${index + 1}`,
        api: fields.api,
        ws: fields.ws,
        wsHealth: fields.health ?? null,
      };
    });
}

const INSTANCES = IS_STAGING
  ? parseStagingInstances(STAGING_URLS)
  : ALL_INSTANCES.filter((instance) => !SKIP_INSTANCES.includes(instance.name));
if (INSTANCES.length === 0) {
  throw new Error('no instances to target: LOAD_SKIP_INSTANCES removed all of them');
}
const LOAD_PROFILE = IS_STAGING
  ? `staging (LOAD_BASE_URLS, ${INSTANCES.length} instance(s))`
  : SKIP_INSTANCES.length > 0
    ? `N-1 (instances down: ${SKIP_INSTANCES.join(', ')})`
    : 'full (3 instances)';

const runId = `${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;

function log(line) {
  console.log(line);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runInherit(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: 'inherit',
      ...options,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${command} ${args.join(' ')} exited ${signal ?? code}`));
    });
  });
}

function composeInherit(args, options = {}) {
  return runInherit(
    'docker',
    ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, '-f', AUTH_OVERRIDE, ...args],
    options,
  );
}

function runCapture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const {timeoutMs, ...spawnOptions} = options;
    const child = spawn(command, args, {cwd: ROOT, ...spawnOptions});
    let stdout = '';
    let stderr = '';
    let timer = null;
    const settle = (fn, value) => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      fn(value);
    };
    if (timeoutMs) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        settle(reject, new Error(`${command} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => settle(reject, error));
    child.on('exit', (code) =>
      settle(resolve, {code: code ?? -1, stdout, stderr}),
    );
  });
}

async function composeCaptureOk(args, options = {}) {
  const result = await runCapture(
    'docker',
    ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, '-f', AUTH_OVERRIDE, ...args],
    options,
  );
  if (result.code !== 0) {
    throw new Error(`compose ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const response = await fetch(url, {...options, signal: controller.signal});
    const body = await response.text();
    let parsed = null;
    if (body !== '') {
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = body;
      }
    }
    return {status: response.status, ok: response.ok, body: parsed};
  } finally {
    clearTimeout(timer);
  }
}

async function api(instance, pathname, options = {}) {
  const {status, ok, body} = await fetchJson(`${instance.api}${pathname}`, options);
  if (!ok) {
    throw new Error(`${options.method ?? 'GET'} ${instance.name}${pathname} -> ${status} ${JSON.stringify(body)}`);
  }
  return body;
}

async function waitFor(label, read, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  let lastError;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) {
        return last;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  const observed = lastError ? String(lastError) : JSON.stringify(last, null, 2);
  throw new Error(`${label} timed out after ${timeoutMs}ms; last: ${observed}`);
}

function percentile(sorted, p) {
  if (sorted.length === 0) {
    return null;
  }
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length === 0 ? null : sorted[sorted.length - 1],
  };
}

function parseSizeMiB(raw) {
  const match = /^([\d.]+)(KiB|MiB|GiB|B)/.exec(raw ?? '');
  if (!match) {
    return null;
  }
  const value = Number(match[1]);
  switch (match[2]) {
    case 'B':
      return value / (1024 * 1024);
    case 'KiB':
      return value / 1024;
    case 'GiB':
      return value * 1024;
    default:
      return value;
  }
}

// ---------------------------------------------------------------------------
// Worker: drives a strided slice of the clients
// ---------------------------------------------------------------------------

const MARKER_PATTERN = /w(\d+)c(\d+)@(\d+)/g;

async function runWorker() {
  const {
    workerIndex,
    workerCount,
    instances,
    hotDocumentId,
    otherDocumentIds,
    otherDocClients,
    otherDocWriters,
    hotDocClients,
    totalClients,
    rampMs,
    auth,
  } = workerData;

  const {HocuspocusProvider} = await import('@hocuspocus/provider');
  const Y = await import('yjs');
  const workerIssuer = auth === undefined ? undefined : await createTokenIssuer(auth);
  if (workerIssuer !== undefined) {
    process.once('exit', () => workerIssuer.cleanup());
  }

  const port = parentPort;
  const clients = [];
  let steadyStart = Infinity;
  let steadyEnd = 0;
  let stopped = false;
  const stats = {
    editsSent: 0,
    clientsTotal: 0,
    syncedClients: 0,
    connectFailures: 0,
    connectionDrops: 0,
    authFailures: 0,
    maxAttemptsFailed: 0,
    excludedStale: 0,
    excludedRamp: 0,
    closeCodes: {},
  };
  let sameSamples = [];
  let crossSamples = [];
  const loops = new Set();

  port.on('message', (message) => {
    if (message.type === 'steady') {
      steadyStart = message.start;
      steadyEnd = message.end;
    } else if (message.type === 'stop') {
      steadyEnd = Math.min(steadyEnd, Date.now());
      stopped = true;
    }
  });

  function postProgress() {
    port.postMessage({
      type: 'progress',
      workerIndex,
      synced: stats.syncedClients,
      connectFailures: stats.connectFailures,
      clientsTotal: stats.clientsTotal,
    });
  }

  function postSamples() {
    if (sameSamples.length > 0 || crossSamples.length > 0) {
      port.postMessage({
        type: 'samples',
        same: sameSamples,
        cross: crossSamples,
      });
      sameSamples = [];
      crossSamples = [];
    }
  }

  const sampleTimer = setInterval(postSamples, 10_000);
  const progressTimer = setInterval(postProgress, 1_000);

  /**
   * The global client spec for index i (identical computation in every
   * worker, so no coordination is needed): the first `hotDocClients`
   * indices join the hot document and own paragraph slot i; the rest are
   * spread over the other documents with the first `otherDocWriters`
   * clients per document actively typing.
   */
  function specFor(globalIndex) {
    const instance = instances[globalIndex % instances.length];
    if (globalIndex < hotDocClients) {
      return {
        instance,
        documentId: hotDocumentId,
        slot: globalIndex,
        active: true,
        hot: true,
        cadenceMs: [600, 1000],
      };
    }
    const rest = globalIndex - hotDocClients;
    const docIndex = Math.floor(rest / otherDocClients);
    const slotInDoc = rest % otherDocClients;
    return {
      instance,
      documentId: otherDocumentIds[docIndex % otherDocumentIds.length],
      slot: rest, // unique paragraph slot across all cold documents
      active: slotInDoc < otherDocWriters,
      hot: false,
      cadenceMs: [900, 1300],
    };
  }

  function observe(client, spec) {
    // Bounded marker dedupe, keyed by marker with the receive time. The
    // naive unbounded Set grows for as long as the run lasts — GBs over
    // a multi-hour soak — while a marker only needs to be remembered
    // for as long as a redelivery could still yield a fresh sample
    // (< SAMPLE_STALENESS_MS). The horizon gives 2x that margin; the
    // hard cap additionally evicts oldest-first under a pathological
    // flood, where a redelivery would be stale-excluded anyway.
    const seen = new Map(); // marker -> receive epoch ms
    const DEDUPE_HORIZON_MS = 2 * SAMPLE_STALENESS_MS;
    const DEDUPE_SOFT_SIZE = 1024;
    const map = client.doc.getMap(SHARED_MAP);
    map.observeDeep((events) => {
      for (const event of events) {
        if (event.transaction.origin == null) {
          continue; // local change
        }
        if (!event.delta) {
          continue; // YMapEvent for a new paragraph (text starts empty)
        }
        const receiveTime = Date.now();
        const inSteady = receiveTime >= steadyStart && receiveTime <= steadyEnd;
        for (const delta of event.delta) {
          if (typeof delta.insert !== 'string') {
            continue;
          }
          MARKER_PATTERN.lastIndex = 0;
          let match;
          while ((match = MARKER_PATTERN.exec(delta.insert)) !== null) {
            const marker = match[0];
            if (seen.has(marker)) {
              continue;
            }
            seen.set(marker, receiveTime);
            if (seen.size >= DEDUPE_SOFT_SIZE) {
              for (const [known, at] of seen) {
                if (receiveTime - at > DEDUPE_HORIZON_MS) {
                  seen.delete(known);
                }
              }
              while (seen.size > 2 * DEDUPE_SOFT_SIZE) {
                const oldest = seen.keys().next().value;
                if (oldest === undefined) {
                  break;
                }
                seen.delete(oldest);
              }
            }
            const latency = receiveTime - Number(match[3]);
            if (latency > SAMPLE_STALENESS_MS) {
              // Old markers replayed by an initial sync are not
              // propagation samples.
              stats.excludedStale += 1;
              continue;
            }
            if (!inSteady) {
              stats.excludedRamp += 1;
              continue;
            }
            // The marker embeds the WRITER's global client index.
            const writerSpec = specFor(Number(match[2]));
            const cross = writerSpec.instance.name !== spec.instance.name;
            (cross ? crossSamples : sameSamples).push(latency);
          }
        }
      }
    });
  }

  async function connectClient(globalIndex) {
    const spec = specFor(globalIndex);
    const specInstance = spec.instance;
    let token;
    try {
      token = auth === undefined
        ? workerData.token
        : await workerIssuer.mint({
            actor: {id: `w${workerIndex}c${globalIndex}`, name: `Load ${globalIndex}`},
            bucket: 'default',
            documentId: spec.documentId,
            role: 'owner',
          });
    } catch {
      stats.connectFailures += 1;
      return;
    }
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: specInstance.ws,
      name: spec.documentId,
      document: doc,
      token,
    });
    const client = {
      doc,
      provider,
      spec,
      globalIndex,
      synced: false,
      dropped: false,
      loopStarted: false,
    };
    clients.push(client);
    stats.clientsTotal += 1;

    provider.on('synced', ({state}) => {
      if (state && !client.synced) {
        client.synced = true;
        stats.syncedClients += 1;
      }
    });
    provider.on('status', ({state}) => {
      if (state === 'disconnected' && client.synced && !client.dropped) {
        client.dropped = true;
        stats.connectionDrops += 1;
      }
    });
    provider.on('authenticationFailed', () => {
      stats.authFailures += 1;
    });
    provider.on('maxAttemptsFailed', () => {
      stats.maxAttemptsFailed += 1;
    });
    provider.on('close', ({event}) => {
      // Intentional teardown closes every client after the steady window.
      // Those are not connection errors; only count closes while the load
      // window is still active.
      if (stopped || (steadyEnd !== 0 && Date.now() >= steadyEnd)) {
        return;
      }
      const code = event?.code ?? 'none';
      stats.closeCodes[code] = (stats.closeCodes[code] ?? 0) + 1;
    });

    observe(client, spec);
  }

  async function editLoop(client) {
    const spec = client.spec;
    const doc = client.doc;
    while (!stopped && (steadyEnd === 0 || Date.now() < steadyEnd)) {
      if (!client.synced) {
        await sleep(500);
        continue;
      }
      const map = doc.getMap(SHARED_MAP);
      const key = `p${spec.slot}`;
      let text = map.get(key);
      if (text === undefined) {
        text = new Y.Text();
        map.set(key, text);
      }
      const sendTime = Date.now();
      text.insert(text.length, ` w${workerIndex}c${client.globalIndex}@${sendTime}`);
      stats.editsSent += 1;
      const [minMs, maxMs] = spec.cadenceMs;
      await sleep(minMs + Math.random() * (maxMs - minMs));
    }
  }

  // Connect this worker's strided slice, staggered across the ramp exactly
  // like the fleet-wide schedule (global index i connects at i/total of the
  // ramp window).
  const rampStart = Date.now();
  for (let index = workerIndex; index < totalClients; index += workerCount) {
    const dueAt = rampStart + Math.floor((index / totalClients) * rampMs);
    const wait = dueAt - Date.now();
    if (wait > 0) {
      await sleep(wait);
    }
    await connectClient(index);
  }

  // Start an edit loop per active client once it syncs (typing begins
  // during the ramp; only steady-window samples count for the SLOs).
  const loopStarter = setInterval(() => {
    for (const client of clients) {
      if (client.synced && !client.loopStarted) {
        client.loopStarted = true;
        const loop = editLoop(client).finally(() => loops.delete(loop));
        loops.add(loop);
      }
    }
  }, 500);

  // Wait for the main thread's steady window, run through it, then report.
  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (steadyEnd !== 0 && Date.now() > steadyEnd + 1_000) {
        clearInterval(check);
        resolve();
      }
      if (stopped && loops.size === 0) {
        clearInterval(check);
        resolve();
      }
    }, 500);
  });
  clearInterval(loopStarter);
  await Promise.allSettled([...loops]);
  stopped = true;
  await sleep(1_500); // let in-flight updates land in the sample buckets
  postSamples();
  clearInterval(sampleTimer);
  clearInterval(progressTimer);

  for (const client of clients) {
    try {
      client.provider.destroy();
    } catch {
      // Ignore.
    }
  }

  port.postMessage({type: 'workerDone', workerIndex, stats});
  port.close();
}

// ---------------------------------------------------------------------------
// Main thread: stack lifecycle, orchestration, probes, report
// ---------------------------------------------------------------------------

async function startStack() {
  if (IS_STAGING) {
    log(`# staging profile: no local stack (LOAD_BASE_URLS with ${INSTANCES.length} instance(s))`);
    return;
  }
  log(`# stack: docker compose project "${COMPOSE_PROJECT}" (${LOAD_PROFILE})`);
  try {
    await composeInherit(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // Nothing was running.
  }
  const scaleArgs = SKIP_INSTANCES.flatMap((name) => ['--scale', `${name}=0`]);
  await composeInherit([
    'up',
    '-d',
    '--build',
    ...scaleArgs,
    '--wait',
    '--wait-timeout',
    '600',
  ]);
  if (SKIP_INSTANCES.length > 0) {
    log(`# N-1 profile: ${SKIP_INSTANCES.join(', ')} not started (--scale 0)`);
  }
  for (const instance of INSTANCES) {
    const probes = [`${instance.api}/api/ready`];
    if (instance.wsHealth !== null) {
      probes.push(`${instance.wsHealth}/ws/ready`);
    }
    await Promise.all(
      probes.map((url) =>
        waitFor(
          `${instance.name} readiness (${url})`,
          () => fetchJson(url),
          ({ok, body}) => ok && body?.ready === true,
          300_000,
        ),
      ),
    );
  }
  log('# all instances ready');
}

async function containerStats() {
  const result = await runCapture(
    'docker',
    ['stats', '--no-stream', '--format', 'json'],
    {timeoutMs: 10_000},
  );
  const samples = {};
  for (const line of result.stdout.split('\n') ) {
    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      samples[parsed.Name] = parsed;
    } catch {
      // Skip unparseable lines (docker occasionally prints warnings).
    }
  }
  return samples;
}

async function orchestrate() {
  const startedAt = Date.now();
  await startStack();

  // Create the documents up front (any instance sees them all through the
  // shared Postgres).
  const creator = INSTANCES[0];
  const hotCreated = await api(creator, '/api/documents', {
    method: 'POST',
    headers: {authorization: `Bearer ${setupToken}`, 'content-type': 'application/json'},
    body: JSON.stringify({title: `load hot ${runId}`}),
  });
  const hotDocument = hotCreated.document;
  const otherDocumentIds = [];
  const otherDocCount = Math.max(
    1,
    Math.ceil((TARGET_CLIENTS - TARGET_HOT_DOC_CLIENTS) / OTHER_DOC_CLIENTS),
  );
  for (let i = 0; i < otherDocCount; i += 1) {
    const created = await api(creator, '/api/documents', {
      method: 'POST',
      headers: {authorization: `Bearer ${setupToken}`, 'content-type': 'application/json'},
      body: JSON.stringify({title: `load doc ${i} ${runId}`}),
    });
    otherDocumentIds.push(created.document.id);
  }
  log(
    `# documents: 1 hot (${TARGET_HOT_DOC_CLIENTS} clients) + ${otherDocCount} docs x ${OTHER_DOC_CLIENTS} clients (${OTHER_DOC_WRITERS} typing each)`,
  );

  const workerCount = Math.max(
    1,
    Math.min(MAX_WORKERS, Math.ceil(TARGET_CLIENTS / 48), 8),
  );
  log(`# generator: ${workerCount} worker threads for ${TARGET_CLIENTS} clients`);

  const workers = [];
  const sameSamples = [];
  const crossSamples = [];
  const workerStats = [];
  const workerProgress = [];
  const workerErrors = [];
  let workersDone = 0;
  const rampMs = RAMP_SECONDS * 1000;
  // The edit window starts when the generator starts ramping, so the
  // edits-per-second denominator covers ramp + settle + steady (edits
  // happen from the first synced client until steadyEnd), not just the
  // steady window.
  const generatorStartAt = Date.now();

  for (let index = 0; index < workerCount; index += 1) {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: {
        workerIndex: index,
        workerCount,
        instances: INSTANCES,
        hotDocumentId: hotDocument.id,
        otherDocumentIds,
        otherDocClients: OTHER_DOC_CLIENTS,
        otherDocWriters: OTHER_DOC_WRITERS,
        hotDocClients: TARGET_HOT_DOC_CLIENTS,
        totalClients: TARGET_CLIENTS,
        rampMs,
        ...(IS_STAGING
          ? {token: setupToken}
          : {
              auth: {
                issuer: issuer.issuer,
                audience: issuer.audience,
                privateKeyFile: issuer.privateKeyFile,
              },
            }),
      },
    });
    worker.on('message', (message) => {
      if (message.type === 'samples') {
        sameSamples.push(...message.same);
        crossSamples.push(...message.cross);
      } else if (message.type === 'progress') {
        workerProgress[message.workerIndex] = message;
      } else if (message.type === 'workerDone') {
        workerStats[message.workerIndex] = message.stats;
        workersDone += 1;
      }
    });
    worker.on('error', (error) => {
      console.error(`worker ${index} crashed:`, error);
      workerErrors.push({workerIndex: index, error: String(error?.message ?? error)});
      workersDone += 1;
    });
    workers.push(worker);
  }

  // Probes while the workers ramp and run: API latency (1s) and container
  // resources (5s).
  const apiLatencies = new Map(INSTANCES.map((instance) => [instance.name, []]));
  const resourceSeries = new Map(INSTANCES.map((instance) => [instance.name, []]));
  let steadyStart = null;
  let steadyEnd = null;
  let probing = true;
  const probes = (async () => {
    let lastStatsAt = 0;
    while (probing) {
      const round = await Promise.all(
        INSTANCES.map(async (instance) => {
          const t0 = Date.now();
          const response = await fetchJson(`${instance.api}/api/ready`, {
            timeoutMs: 5_000,
          }).catch(() => ({ok: false}));
          return {instance, ms: Date.now() - t0, ok: response.ok};
        }),
      );
      if (steadyStart !== null && Date.now() >= steadyStart) {
        for (const {instance, ms} of round) {
          apiLatencies.get(instance.name).push(ms);
        }
      }
      if (Date.now() - lastStatsAt >= 5_000) {
        lastStatsAt = Date.now();
        const stats = await containerStats().catch(() => ({}));
        for (const instance of INSTANCES) {
          // Scope the match to THIS compose project's containers
          // (flowdoc-load-server-1-1, not any other container whose name
          // merely contains "server-1").
          const container = Object.entries(stats).find(([name]) =>
            name.startsWith(`${COMPOSE_PROJECT}-${instance.name}-`),
          );
          if (!container) {
            continue;
          }
          const mem = parseSizeMiB(container[1].MemUsage?.split('/') [0]);
          const cpu = Number.parseFloat(container[1].CPUPerc);
          if (steadyStart !== null && Date.now() >= steadyStart) {
            resourceSeries.get(instance.name).push({
              at: Date.now(),
              memMiB: mem,
              cpuPct: Number.isFinite(cpu) ? cpu : null,
            });
          }
        }
      }
      await sleep(1_000);
    }
  })();

  // Ramp, settle, then broadcast the steady window. The settle waits for
  // every client to sync (live per-worker progress), bounded at 60s.
  await sleep(rampMs);
  const settleDeadline = Date.now() + 60_000;
  let syncedSoFar = 0;
  let failuresSoFar = 0;
  while (Date.now() < settleDeadline) {
    syncedSoFar = workerProgress.reduce(
      (sum, progress) => sum + (progress?.synced ?? 0),
      0,
    );
    failuresSoFar = workerProgress.reduce(
      (sum, progress) => sum + (progress?.connectFailures ?? 0),
      0,
    );
    if (syncedSoFar + failuresSoFar >= TARGET_CLIENTS) {
      break;
    }
    await sleep(1_000);
  }
  steadyStart = Date.now();
  steadyEnd = steadyStart + STEADY_SECONDS * 1000;
  for (const worker of workers) {
    worker.postMessage({type: 'steady', start: steadyStart, end: steadyEnd});
  }
  log(
    `# steady window: ${STEADY_SECONDS}s (${new Date(steadyStart).toISOString()} -> ${new Date(steadyEnd).toISOString()}); ` +
      `${syncedSoFar}/${TARGET_CLIENTS} clients synced at window start`,
  );

  await new Promise((resolve) => {
    const check = setInterval(() => {
      if (Date.now() >= steadyEnd) {
        clearInterval(check);
        resolve();
      }
    }, 500);
  });
  probing = false;
  await probes;
  for (const worker of workers) {
    worker.postMessage({type: 'stop'});
  }
  // Every worker posts workerDone and closes its port; a crashed worker
  // counts via its error handler. Bounded so a hung worker cannot hang the
  // report.
  await new Promise((resolve) => {
    const deadline = setTimeout(resolve, 60_000);
    const check = setInterval(() => {
      if (workersDone >= workerCount) {
        clearInterval(check);
        clearTimeout(deadline);
        resolve();
      }
    }, 250);
  });
  await Promise.all(workers.map((worker) => worker.terminate()));

  // Teardown the stack before computing (also bounds container stat noise).
  if (!IS_STAGING) {
    try {
      await composeInherit(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
    } catch {
      // Best effort.
    }
  }

  // ----- aggregate -----
  const totals = {
    editsSent: 0,
    clientsTotal: 0,
    syncedClients: 0,
    connectFailures: 0,
    connectionDrops: 0,
    authFailures: 0,
    maxAttemptsFailed: 0,
    excludedStale: 0,
    excludedRamp: 0,
    closeCodes: {},
  };
  for (const stats of workerStats) {
    if (!stats) {
      continue;
    }
    for (const [key, value] of Object.entries(stats)) {
      if (typeof value === 'number') {
        totals[key] = (totals[key] ?? 0) + value;
      }
    }
    for (const [code, count] of Object.entries(stats.closeCodes ?? {})) {
      totals.closeCodes[code] = (totals.closeCodes[code] ?? 0) + count;
    }
  }

  const allSamples = [...sameSamples, ...crossSamples];
  const propagation = {
    all: percentiles(allSamples),
    sameInstance: percentiles(sameSamples),
    crossInstance: percentiles(crossSamples),
  };

  const apiLatencyReport = {};
  for (const instance of INSTANCES) {
    apiLatencyReport[instance.name] = percentiles(apiLatencies.get(instance.name));
  }

  const resources = {};
  const memGrowth = {};
  for (const instance of INSTANCES) {
    const series = resourceSeries.get(instance.name);
    const mems = series.map((point) => point.memMiB).filter((value) => value !== null);
    const cpus = series.map((point) => point.cpuPct).filter((value) => value !== null);
    const first = mems[0] ?? null;
    const last = mems[mems.length - 1] ?? null;
    const max = mems.length === 0 ? null : Math.max(...mems);
    const growth = first !== null && last !== null ? last - first : null;
    resources[instance.name] = {
      samples: series.length,
      cpuAvgPct: cpus.length === 0 ? null : cpus.reduce((a, b) => a + b, 0) / cpus.length,
      cpuMaxPct: cpus.length === 0 ? null : Math.max(...cpus),
      memFirstMiB: first,
      memLastMiB: last,
      memMaxMiB: max,
      memGrowthMiB: growth,
    };
    memGrowth[instance.name] = growth;
  }

  const worstApi = INSTANCES.reduce(
    (worst, instance) => {
      const stats = apiLatencyReport[instance.name];
      return {
        p95: Math.max(worst.p95, stats.p95 ?? 0),
        p99: Math.max(worst.p99, stats.p99 ?? 0),
      };
    },
    {p95: 0, p99: 0},
  );

  // 1000 (normal) and 1005 (no status) are expected during provider
  // reconnects and are reported for diagnostics, not treated as failures.
  // A client that exhausts reconnects is already covered by
  // maxAttemptsFailed; auth failures have their own counter.
  const abnormalCloseCodeEvents = Object.entries(totals.closeCodes)
    .filter(([code]) => code !== '1000' && code !== '1005')
    .reduce((sum, [, count]) => sum + count, 0);
  // A crashed worker (or one whose report never arrived) silently drops
  // its stats, and a client shortfall would otherwise still pass the
  // error gates — so completeness and the target count are gates now.
  const workerReportsComplete =
    workersDone === workerCount &&
    workerErrors.length === 0 &&
    workerStats.length === workerCount &&
    workerStats.every((stats) => stats !== undefined);
  const connectionErrorTotal =
    totals.connectionDrops +
    totals.connectFailures +
    totals.authFailures +
    totals.maxAttemptsFailed +
    abnormalCloseCodeEvents;

  const rules = [
    {
      name: 'generator workers all reported (no crashed or truncated workers)',
      target: workerCount,
      actual: workerStats.filter((stats) => stats !== undefined).length,
      pass: workerReportsComplete,
    },
    {
      name: `all ${TARGET_CLIENTS} target clients connected and synced`,
      target: TARGET_CLIENTS,
      actual: totals.syncedClients,
      pass: totals.syncedClients === TARGET_CLIENTS,
    },
    {
      name: 'no connection errors (drops, connect failures, auth failures, max-attempts, abnormal close frames)',
      target: 0,
      actual: connectionErrorTotal,
      pass: connectionErrorTotal === 0,
    },
    {
      name: 'propagation p95 (same DC, <= 250ms)',
      target: 250,
      actual: propagation.all.p95,
      pass: propagation.all.p95 !== null && propagation.all.p95 <= 250,
    },
    {
      name: 'propagation p95 cross-instance (<= 250ms, same-DC row)',
      target: 250,
      actual: propagation.crossInstance.p95,
      pass: propagation.crossInstance.p95 !== null && propagation.crossInstance.p95 <= 250,
    },
    {
      name: 'API latency p95 (<= 300ms)',
      target: 300,
      actual: worstApi.p95,
      pass: worstApi.p95 <= 300,
    },
    {
      name: 'API latency p99 (<= 1s)',
      target: 1000,
      actual: worstApi.p99,
      pass: worstApi.p99 <= 1000,
    },
    {
      name: 'memory growth per instance over the steady window (<= 256MiB)',
      target: MEM_GROWTH_LIMIT_MIB,
      actual: Math.max(...Object.values(memGrowth).map((value) => value ?? 0)),
      pass:
        !IS_STAGING &&
        Object.values(memGrowth).length === INSTANCES.length &&
        Object.values(memGrowth).every((value) => value !== null && value <= MEM_GROWTH_LIMIT_MIB),
      notEvaluated: IS_STAGING,
      notEvaluatedReason: IS_STAGING
        ? 'staging profile (LOAD_BASE_URLS): no docker access to the remote instances, so per-instance memory cannot be sampled'
        : undefined,
    },
  ];

  const report = {
    meta: {
      run: runId,
      command: `npm run test:load (LOAD_CLIENTS=${TARGET_CLIENTS}, LOAD_HOT_DOC_CLIENTS=${TARGET_HOT_DOC_CLIENTS}, LOAD_RAMP_SECONDS=${RAMP_SECONDS}, LOAD_STEADY_SECONDS=${STEADY_SECONDS}, LOAD_WORKERS=${workerCount}${SKIP_INSTANCES.length > 0 ? `, LOAD_SKIP_INSTANCES=${SKIP_INSTANCES.join(',')}` : ''}${IS_STAGING ? ', LOAD_BASE_URLS=<staging>' : ''})`,
      profile: LOAD_PROFILE,
      stack: `${COMPOSE_FILE} (compose project ${COMPOSE_PROJECT})`,
      host: {
        hostname: hostname(),
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        cpus: cpus().length,
      },
      totalRuntimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    },
    generator: {
      workers: workerCount,
      workersDone,
      workerStatsReceived: workerStats.filter((stats) => stats !== undefined).length,
      workerErrors,
      note: 'a crashed or non-reporting worker fails the "generator workers all reported" gate — its stats cannot be silently dropped',
    },
    clients: {
      target: TARGET_CLIENTS,
      connected: totals.syncedClients,
      connectFailures: totals.connectFailures,
      drops: totals.connectionDrops,
      authFailures: totals.authFailures,
      maxAttemptsFailed: totals.maxAttemptsFailed,
      assignedPerInstance: Object.fromEntries(
        INSTANCES.map((instance, index) => [
          instance.name,
          Math.floor((TARGET_CLIENTS - index - 1) / INSTANCES.length) + 1,
        ]),
      ),
      assignedPerInstanceNote: 'the round-robin ASSIGNMENT split (the observed total is "connected")',
    },
    documents: {
      hotDocClients: TARGET_HOT_DOC_CLIENTS,
      otherDocuments: otherDocCount,
      clientsPerOtherDoc: OTHER_DOC_CLIENTS,
      activeWritersPerOtherDoc: OTHER_DOC_WRITERS,
    },
    phases: {
      rampSeconds: RAMP_SECONDS,
      settleNote: 'steady starts once every client is synced (bounded 60s after ramp)',
      steadySeconds: STEADY_SECONDS,
      steadyStartedWithSynced: syncedSoFar,
    },
    edits: {
      total: totals.editsSent,
      perSecondAvg: Number(
        (
          totals.editsSent /
          Math.max(1, (steadyEnd - generatorStartAt) / 1000)
        ).toFixed(1),
      ),
      perSecondNote: 'denominator = steadyEnd - generatorStart (ramp + settle + steady, the full edit window)',
    },
    propagationMs: {
      ...propagation,
      excludedStale: totals.excludedStale,
      excludedRamp: totals.excludedRamp,
      note: 'latency = receive time - send time embedded in the marker (same host clock); samples outside the steady window or >5s old are excluded',
    },
    apiLatencyMs: apiLatencyReport,
    closeCodes: totals.closeCodes,
    resources: {
      perInstance: resources,
      note: 'docker stats --no-stream --format json, sampled every 5s during the steady window',
    },
    slo: {
      source: 'docs/superpowers/specs/2026-12-06-multi-instance-deployment-design.md — Observability and SLOs',
      na: [
        IS_STAGING
          ? 'cross-DC propagation p95 <= 500ms — measured here only if the LOAD_BASE_URLS instances actually span data centres (record which)'
          : 'cross-DC propagation p95 <= 500ms — N/A: single-DC local stack; the staging seam is LOAD_BASE_URLS',
        'reconnect p95/p99 10s/30s — N/A in this mode: no instance failure injected (asserted by test:chaos kill-instance)',
        'availability/RPO/RTO rows — asserted by the chaos modes, not by a plain load run',
      ],
      rules,
      pass: rules.every((rule) => rule.pass),
      notEvaluated: rules
        .filter((rule) => rule.notEvaluated)
        .map((rule) => rule.name),
    },
  };

  log('\n# ----- JSON report -----');
  log(JSON.stringify(report, null, 2));
  log('# ----- end report -----');
  const failed = rules.filter((rule) => !rule.pass && !rule.notEvaluated);
  const notEvaluated = rules.filter((rule) => rule.notEvaluated);
  if (failed.length > 0) {
    console.error('\nload: FAILED — SLO gate(s) missed:');
    for (const rule of failed) {
      console.error(`  - ${rule.name}: actual ${rule.actual} vs target ${rule.target}`);
    }
    process.exitCode = 1;
  } else if (notEvaluated.length > 0) {
    // Every gate that COULD be evaluated passed, but at least one cannot be
    // in this environment. That is a done-with-unevaluated-gates run: the
    // exit code is 2 so no downstream record can mistake it for a full
    // pass (the same never-a-fake-pass contract as the chaos harness).
    console.error('\nload: DONE WITH UNEVALUATED GATES — never record this run as a full pass:');
    for (const rule of notEvaluated) {
      console.error(`  - ${rule.name}: ${rule.notEvaluatedReason ?? 'not evaluable in this environment'}`);
    }
    process.exitCode = 2;
  } else {
    log(`\nload: PASS (${LOAD_PROFILE}) — ${totals.editsSent} edits, p95 ${propagation.all.p95}ms, p99 ${propagation.all.p99}ms`);
  }
  return process.exitCode ?? 0;
}

let earlyExitCode = 0;
if (isMainThread) {
  process.once('SIGINT', () => {
    void composeInherit(['down', '-v', '--remove-orphans'], {stdio: 'ignore'})
      .catch(() => {})
      .finally(() => process.exit(130));
  });
  process.once('SIGTERM', () => {
    void composeInherit(['down', '-v', '--remove-orphans'], {stdio: 'ignore'})
      .catch(() => {})
      .finally(() => process.exit(143));
  });
  try {
    await orchestrate();
  } catch (error) {
    console.error(`\nload: FAILED — ${error instanceof Error ? error.message : error}`);
    try {
      await composeInherit(['logs', '--no-color', '--timestamps', '--tail', '200']);
    } catch {
      // Best effort.
    }
    try {
      await composeInherit(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
    } catch {
      // Best effort.
    }
    earlyExitCode = 1;
  }
  process.exit(process.exitCode ?? earlyExitCode);
} else {
  await runWorker();
}
