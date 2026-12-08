/**
 * Prometheus metrics for one instance.
 *
 * A single registry carries every `flowdoc_*` family; `GET /metrics` (wired
 * in api.ts) serves exactly this registry. Every label set is bounded: the
 * only label values are fixed enumerations (store outcomes, HTTP routes
 * declared by the code, Redis client roles) plus the registry-wide
 * `instance` label, which is one value per process. Anything a client can
 * influence — document ids, paths, token subjects — must never become a
 * label.
 *
 * `/metrics` is private-network only and intentionally unauthenticated: the
 * deployment's ingress must never route it publicly (plan ruling R5). The
 * module owns no timers or sockets, so it cannot keep the process alive
 * during shutdown (Task 12 contract).
 */

import type {Request, Response} from 'express';
import {operationalError} from './observability.js';
import {Counter, Gauge, Histogram, Registry} from 'prom-client';

import {getInstanceState} from './instance.js';

/**
 * The one Prometheus registry for this process. Modules must register their
 * metrics here rather than against prom-client's global default register,
 * so `/metrics` and `metrics.registry` always agree.
 */
const registry = new Registry();

// One bounded label value per process: the instance identity from the
// deployment contract (`INSTANCE_ID` or the hostname). Scraping N instances
// yields N series per family — the same cardinality a Prometheus target
// label would add, never a per-request blowup.
registry.setDefaultLabels({instance: getInstanceState().id});

/** The live collaboration server, as the gauges read their counts from. */
export type MetricsServerCounts = {
  getConnectionsCount(): number;
  getDocumentsCount(): number;
};

let serverCounts: MetricsServerCounts | undefined;

/**
 * Publishes the collaboration server as the source of the connection and
 * room gauges. They are scrape-time collect functions reading the server's
 * own bookkeeping, so they can never drift the way hook-driven inc/dec
 * wiring can (direct connections — the markdown/block/translation paths —
 * never fire the `connected` hook, and a connection rejected at
 * `onConnect` or `onAuthenticate` never fires `onDisconnect`).
 *
 * Pass `undefined` to zero the gauges, e.g. after the server is destroyed.
 */
export function setMetricsServerCounts(
  source: MetricsServerCounts | undefined,
): void {
  serverCounts = source;
}

/** Second-scale buckets shared by the duration histograms. */
const SECONDS_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const wsConnections = new Gauge({
  name: 'flowdoc_ws_connections',
  help: 'Collaboration connections currently hosted by this instance.',
  collect() {
    this.set(serverCounts?.getConnectionsCount() ?? 0);
  },
  registers: [registry],
});

const roomsLoaded = new Gauge({
  name: 'flowdoc_rooms_loaded',
  help: 'Documents currently loaded in memory on this instance.',
  collect() {
    this.set(serverCounts?.getDocumentsCount() ?? 0);
  },
  registers: [registry],
});

const redisPublishSeconds = new Histogram({
  name: 'flowdoc_redis_publish_seconds',
  help: 'Duration of Redis publishes by this instance.',
  buckets: SECONDS_BUCKETS,
  registers: [registry],
});

const storeSeconds = new Histogram({
  name: 'flowdoc_document_store_seconds',
  help: 'Duration of transactional document revision stores, by outcome.',
  buckets: SECONDS_BUCKETS,
  labelNames: ['outcome'],
  registers: [registry],
});

const storeLockWaitSeconds = new Histogram({
  name: 'flowdoc_document_store_lock_wait_seconds',
  help: 'Time the document transaction advisory lock took to acquire.',
  buckets: SECONDS_BUCKETS,
  registers: [registry],
});

const historyFlushSeconds = new Histogram({
  name: 'flowdoc_history_flush_seconds',
  help: 'Duration of coalesced history flushes.',
  buckets: SECONDS_BUCKETS,
  registers: [registry],
});

const httpRequestSeconds = new Histogram({
  name: 'flowdoc_http_request_seconds',
  help: 'Duration of HTTP requests, by method, matched route, and status.',
  // Route labels are the patterns declared by the code (never raw paths,
  // which would carry unbounded document ids), so the label set is bounded.
  buckets: SECONDS_BUCKETS,
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});

export const treeAuthoringMutations = new Counter({
  name: 'flowdoc_tree_authoring_mutations_total',
  help: 'Committed policy-aware tree authoring commands, by operation and outcome.',
  // Only add/rename/remove/move and success are used. No tree, actor, policy,
  // grant, content, reference, or error value is ever a label.
  labelNames: ['operation', 'outcome'],
  registers: [registry],
});

/**
 * The fixed metrics surface Task 13 produces. The extra Redis counters
 * below live in the same registry but outside this object, keeping the
 * documented shape exact.
 */
/** Rejects identifiers, hashes, URLs, and user-controlled metric dimensions. */
export function assertSafeMetricLabels(labels: Record<string, string>): void {
  const allowed = new Set(['method','route','status','operation','outcome','client','dependency','result']);
  for (const [name,value] of Object.entries(labels)) {
    if (!allowed.has(name) || !/^[A-Za-z0-9_:./*?=&-]{1,128}$/.test(value) ||
      /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.test(value) ||
      /(?:[a-f0-9]{32,}|[A-Za-z0-9_-]{22,})/.test(value)) {
      throw new Error('Unsafe metric label cardinality');
    }
  }
}

export const metrics: {
  registry: Registry;
  wsConnections: Gauge;
  roomsLoaded: Gauge;
  redisPublishSeconds: Histogram;
  storeSeconds: Histogram;
  storeLockWaitSeconds: Histogram;
  historyFlushSeconds: Histogram;
  httpRequestSeconds: Histogram;
  treeAuthoringMutations: Counter;
} = {
  registry,
  wsConnections,
  roomsLoaded,
  redisPublishSeconds,
  storeSeconds,
  storeLockWaitSeconds,
  historyFlushSeconds,
  httpRequestSeconds,
  treeAuthoringMutations,
};

/** Redis publish outcomes: `delivered` or `error` — a fixed pair. */
export const redisPublishes = new Counter({
  name: 'flowdoc_redis_publishes_total',
  help: 'Redis publishes by this instance, by outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});

/** Heartbeat client roles — one of two fixed values. */
export const redisReconnects = new Counter({
  name: 'flowdoc_redis_reconnects_total',
  help: 'Reconnect attempts by the heartbeat Redis clients, by client role.',
  labelNames: ['client'],
  registers: [registry],
});

/**
 * Transport rebuilds by the heartbeat fence: the fence recycles its
 * pub/sub pair on a bounded cadence while unhealthy, because a partition
 * can leave the old connections established-but-dead. A persistently
 * climbing value means the fence keeps suspecting its transport — the
 * outage is real and not healing.
 */
export const redisHeartbeatRecycles = new Counter({
  name: 'flowdoc_redis_heartbeat_recycles_total',
  help: 'Heartbeat transport rebuilds by this instance (fires while the fence is unhealthy).',
  registers: [registry],
});

/**
 * The design's `dependency_up{dependency=...}` signal, fed by the
 * background fences: the Postgres health monitor and the Redis heartbeat.
 * 0 means the instance has fenced (or never proven) that dependency —
 * alert on any transition that persists past the fence windows.
 */
export const dependencyUp = new Gauge({
  name: 'flowdoc_dependency_up',
  help: 'Whether a dependency is currently healthy from this instance (1 = healthy).',
  labelNames: ['dependency'],
  registers: [registry],
});

/** Consecutive-failure fence trips by the Postgres health monitor. */
export const postgresProbeFailures = new Counter({
  name: 'flowdoc_postgres_probe_failures_total',
  help:
    'Probe failures counted by the Postgres health monitor (one per failed probe at and after the fence threshold).',
  registers: [registry],
});

/**
 * The document-lifecycle LISTEN connection's health. 0 means lifecycle
 * notifications (delete / key-rotation eviction) are not being received —
 * a paging alert, because live-room eviction is not covered by the DEK
 * TTL. Dropped to 0 the moment the connection is lost, restored when
 * LISTEN is re-established (which also evicts every loaded room).
 */
export const documentLifecycleListenerUp = new Gauge({
  name: 'flowdoc_document_lifecycle_listener_up',
  help: 'Whether the document-lifecycle LISTEN connection is established.',
  registers: [registry],
});

/** Post-commit pg_notify failures for lifecycle events. */
export const lifecycleNotifyFailures = new Counter({
  name: 'flowdoc_document_lifecycle_notify_failures_total',
  help:
    'Post-commit document_lifecycle pg_notify failures (a failed notify leaves live rooms serving a deleted/rotated document until the reconciliation sweep evicts them).',
  registers: [registry],
});

/** Migration outcomes only: no tree, principal, capability, or diff labels. */
export const treeMigrations = new Counter({
  name: 'flowdoc_tree_migrations_total',
  help: 'Historical tree migration outcomes (equivalent, ownerOnly, alreadyComplete, failed, unrepresentable).',
  labelNames: ['outcome'],
  registers: [registry],
});

export const treeMigrationGrants = new Counter({
  name: 'flowdoc_tree_migration_grants_total',
  help: 'Owner-approved migration grant changes, without tree or principal labels.',
  registers: [registry],
});

/**
 * Express handler that serves the registry in the Prometheus text format.
 *
 * No auth on purpose (private network only) and no caching: scrapes are
 * cheap collect calls over in-memory state. Errors are logged and answered
 * with a 500; a failed collection must never crash the process.
 */
export function metricsHandler(_req: Request, res: Response): void {
  void registry
    .metrics()
    .then((body) => {
      res.setHeader('Content-Type', registry.contentType);
      res.end(body);
    })
    .catch((error: unknown) => {
      operationalError('MetricsCollectionFailed','/metrics');
      res.status(500).end('Could not collect metrics');
    });
}
