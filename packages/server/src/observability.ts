export type OperationalEvent = {
  at: string;
  region: string;
  routeId: string;
  statusClass: string;
  latencyBucket: string;
  errorCode?: string;
  result: string;
};

const ROUTES = new Set([
  '/api/documents/:id', '/api/documents/:id/markdown', '/api/documents/:id/tree',
  '/api/documents/:id/comments', '/api/events', '/api/ready',
  '/api/privacy/erasures', '/api/privacy/erasures/:erasureId/approve',
  '/api/privacy/holds', '/api/privacy/holds/:holdId', '/api/csp-report', '/metrics', 'hocuspocus:update',
  'hocuspocus:authenticate', 'tree-retention-worker', 'unknown', 'unmatched',
]);
const RESULTS = new Set(['success', 'failure', 'denied', 'rate-limited', 'dry-run', 'erased', 'held']);
const ERROR_CODES = new Set([
  'InternalError','TreeForbidden','RateLimited','MigrationFailed','MetricsCollectionFailed',
  'RuntimeDatabaseDisconnected','RetentionDatabaseDisconnected','DocumentEventFailed','DocumentListenerFailed',
  'CollaborationMessageRejected','CollaborationUpdateRejected','CollaborationStoreFailed','HistoryRecordFailed',
  'AssetCleanupFailed','StorageCleanupFailed','FlowdocLeaseReleaseFailed','FlowdocImportFailed',
  'FlowdocSweepFailed','RoomReconciliationFailed','ShutdownFailed','RedisListenerFailed',
  'RedisHealthFailed','PostgresHealthFailed','TreeEventListenerFailed','TreeProjectionFailed',
  'TreePublishFailed','TreeReconciliationFailed','TreeRestoreFailed','TreeAuthoringFailed',
  'PdfFeatureDisabled','PdfAuditFailed',
]);
const STATUS = new Set(['1xx', '2xx', '3xx', '4xx', '5xx', 'unknown']);
const LATENCY = new Set(['0-9ms', '10-49ms', '50-99ms', '100-249ms', '250-999ms', '1s+', 'unknown']);

function own(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}
function text(value: unknown, fallback: string, pattern: RegExp, max: number): string {
  return typeof value === 'string' && value.length <= max && pattern.test(value) ? value : fallback;
}
function safeAt(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return 'unknown';
  return Number.isNaN(Date.parse(value)) ? 'unknown' : value;
}

/** Strict field projection: arbitrary nested values, getters, errors and rows never serialize. */
export function sanitizeOperationalEvent(value: unknown): OperationalEvent {
  const route = own(value, 'routeId');
  const status = own(value, 'statusClass');
  const latency = own(value, 'latencyBucket');
  const result = own(value, 'result');
  const code = own(value, 'errorCode');
  const event: OperationalEvent = {
    at: safeAt(own(value, 'at')),
    region: text(own(value, 'region'), 'unknown', /^[a-z0-9-]{1,32}$/, 32),
    routeId: typeof route === 'string' && ROUTES.has(route) ? route : 'unknown',
    statusClass: typeof status === 'string' && STATUS.has(status) ? status : 'unknown',
    latencyBucket: typeof latency === 'string' && LATENCY.has(latency) ? latency : 'unknown',
    result: typeof result === 'string' && RESULTS.has(result) ? result : 'failure',
  };
  if (typeof code === 'string' && ERROR_CODES.has(code)) event.errorCode = code;
  return event;
}

export function sanitizeOperationalJson(value: unknown): string {
  return JSON.stringify(sanitizeOperationalEvent(value));
}

/** Application/proxy/analytics/support emitters all cross this one boundary. */
export function operationalLog(value: unknown): void {
  console.log(sanitizeOperationalJson(value));
}

/** Failure sink with no raw error/URL/ID/stack parameter by construction. */
export function operationalError(errorCode: string, routeId = 'unknown'): void {
  operationalLog({at: new Date().toISOString(),routeId,statusClass: '5xx',latencyBucket: 'unknown',errorCode,result: 'failure'});
}
