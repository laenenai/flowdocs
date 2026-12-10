import type {RequestHandler} from 'express';

/**
 * Options for {@link buildCsp} and {@link securityHeaders}.
 */
export type SecurityHeadersOptions = {
  /**
   * Space-separated CSP source list for `connect-src`, e.g.
   * `'self' https://api.example.com wss://collab.example.com`. Defaults
   * to the `CSP_CONNECT_SRC` environment variable, then to `'self'`.
   */
  connectSrc?: string;
  /**
   * Emit `Content-Security-Policy-Report-Only` instead of the enforcing
   * `Content-Security-Policy` header. Accepted by {@link buildCsp}—callers
   * forward their whole options object—because report-only mode selects
   * the header name, not the policy grammar.
   */
  reportOnly?: boolean;
};

/**
 * The PDF-safe baseline. Every directive is listed explicitly so that
 * `default-src 'none'` never quietly widens one of them:
 *
 * - `script-src 'self' 'wasm-unsafe-eval'` — app and docs assets are
 *   same-origin; a WASM PDF renderer needs `wasm-unsafe-eval`. No
 *   remote script origins and no full `unsafe-eval`.
 * - `worker-src 'self' blob:` — a blob-based PDF.js-style worker, nothing
 *   else.
 * - `img-src 'self' blob: data:` — same-origin assets plus the blob/data
 *   images a PDF page renders into.
 * - `style-src 'self' 'unsafe-inline'` — bundled CSS plus the inline
 *   styles the docs pages and editor inject.
 * - `object-src 'none'` — no plugin content (PDFs render in-app).
 * - `frame-ancestors 'none'` — nothing may embed this origin.
 * - `base-uri 'none'` — no `<base>` hijack of relative URLs.
 * - `form-action 'self'` — forms can only target this origin.
 * - `connect-src` — deployment-configurable so the SPA's API, SSE, and
 *   Hocuspocus origins can be listed; everything else stays closed
 *   through `default-src 'none'`.
 */
const CSP_BASE_DIRECTIVES = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "img-src 'self' blob: data:",
  "style-src 'self' 'unsafe-inline'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
] as const;

/**
 * This service needs none of the browser's powerful features, so the
 * standard set is denied explicitly.
 */
const PERMISSIONS_POLICY =
  'accelerometer=(), camera=(), geolocation=(), gyroscope=(), ' +
  'magnetometer=(), microphone=(), payment=(), usb=()';

/**
 * A single CSP source: scheme, host, port, path, or quoted keyword. `;`
 * is the directive separator and is refused so operator-supplied
 * `CSP_CONNECT_SRC` cannot append directives such as `report-uri`.
 */
const CSP_SOURCE_RE = /^[!-:<-~]{1,256}$/;
const MAX_CONNECT_SRC_SOURCES = 32;

/**
 * Validates and normalizes a `connect-src` source list. The value is
 * operator configuration interpolated into a response header, so control
 * characters are refused — fail-fast at construction, i.e. startup —
 * rather than being allowed to split the header, and the size is bounded
 * so the header cannot grow without limit.
 */
function normalizeConnectSrc(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '') {
    return "'self'";
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(
      'connectSrc must not contain control characters; list ' +
        'space-separated CSP sources (CSP_CONNECT_SRC)',
    );
  }
  const sources = trimmed.split(/\s+/);
  if (sources.length > MAX_CONNECT_SRC_SOURCES) {
    throw new Error(
      `connectSrc must list at most ${MAX_CONNECT_SRC_SOURCES} sources`,
    );
  }
  for (const source of sources) {
    if (!CSP_SOURCE_RE.test(source)) {
      throw new Error(
        `connectSrc contains an invalid CSP source: ${JSON.stringify(source)}`,
      );
    }
  }
  return sources.join(' ');
}

/**
 * Builds the PDF-safe Content-Security-Policy. `connect-src` comes from
 * `options.connectSrc`, then the `CSP_CONNECT_SRC` environment variable,
 * then `'self'`.
 */
export function buildCsp(
  options: SecurityHeadersOptions = {},
): string {
  const configured =
    options.connectSrc?.trim() ||
    process.env.CSP_CONNECT_SRC?.trim() ||
    "'self'";
  return [
    ...CSP_BASE_DIRECTIVES,
    `connect-src ${normalizeConnectSrc(configured)}`,
    // Violation telemetry uses the credential-free intake, never a remote
    // reporting service that could receive document URLs or cookies.
    'report-uri /api/csp-report',
  ].join('; ');
}

/**
 * Middleware that sets the PDF-safe CSP plus hardening headers on every
 * response. Mount before all routes so API JSON, docs pages, assets,
 * SSE, and error responses all carry the same policy; SSE is unaffected
 * because the headers are stamped before the stream opens.
 *
 * COOP/COEP are deliberately not set yet: no renderer needs
 * cross-origin isolation today, and COEP `require-corp` would break
 * every cross-origin image in existing documents. The switch, once a
 * threaded (SharedArrayBuffer) PDF/WASM renderer proves it is needed:
 * add `Cross-Origin-Opener-Policy: same-origin` and
 * `Cross-Origin-Embedder-Policy: require-corp` here, then audit
 * `img-src` — every cross-origin image a document embeds must send CORP
 * or CORS headers or it will be blocked.
 */
export function securityHeaders(
  options: SecurityHeadersOptions = {},
): RequestHandler {
  // Built once at construction: the policy only changes with options or
  // process.env, both fixed for the life of the app.
  const csp = buildCsp(options);
  const cspHeader = options.reportOnly
    ? 'Content-Security-Policy-Report-Only'
    : 'Content-Security-Policy';
  return (_req, res, next) => {
    res.setHeader(cspHeader, csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    next();
  };
}
