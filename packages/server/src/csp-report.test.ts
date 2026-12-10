import type {Server} from 'node:http';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {createApi} from './api.js';
import {metrics} from './metrics.js';

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = createApi({} as never, {} as never);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No test port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

async function post(
  body: string,
  contentType = 'application/csp-report',
  clientIp = '198.51.100.10',
): Promise<Response> {
  return fetch(`${baseUrl}/api/csp-report`, {
    method: 'POST',
    headers: {'content-type': contentType, 'x-forwarded-for': clientIp},
    body,
  });
}

async function cspSamples(): Promise<Array<{directive: string; disposition: string; value: number}>> {
  const scrape = await metrics.registry.metrics();
  return scrape.split('\n').flatMap((line) => {
    if (!line.startsWith('flowdoc_pdf_csp_reports_total{')) return [];
    const directive = /directive="([^"]+)"/.exec(line)?.[1] ?? '';
    const disposition = /disposition="([^"]+)"/.exec(line)?.[1] ?? '';
    return [{directive, disposition, value: Number(line.slice(line.lastIndexOf(' ') + 1))}];
  });
}

describe('POST /api/csp-report', () => {
  it('accepts unauthenticated CSP Level 2 reports and bounds the labels', async () => {
    const before = await cspSamples();
    const response = await post(JSON.stringify({'csp-report': {
      'document-uri': 'https://app.example/document?token=level2-secret',
      'blocked-uri': 'https://evil.example/payload?session=level2-secret',
      'source-file': 'https://app.example/private.js?token=level2-secret',
      'script-sample': 'level2-secret',
      'effective-directive': 'script-src',
      disposition: 'report',
    }}), 'application/csp-report', '198.51.100.11');

    expect(response.status).toBe(204);
    const after = await cspSamples();
    const delta = after.find((sample) => sample.directive === 'script-src' && sample.disposition === 'report')!.value -
      (before.find((sample) => sample.directive === 'script-src' && sample.disposition === 'report')?.value ?? 0);
    expect(delta).toBe(1);
    expect(after.every((sample) => ['script-src', 'worker-src', 'connect-src', 'img-src', 'style-src', 'default-src', 'unknown'].includes(sample.directive))).toBe(true);
  });

  it('accepts Level 3 JSON, reports+json, and plain-text JSON bodies', async () => {
    const level3 = JSON.stringify([{
      type: 'csp-violation',
      body: {
        documentURL: 'https://app.example/document?token=level3-secret',
        blockedURL: 'data:text/plain,level3-secret',
        sourceFile: 'https://app.example/private.js?token=level3-secret',
        sample: 'level3-secret',
        effectiveDirective: 'worker-src',
        disposition: 'enforce',
      },
    }]);
    for (const [index, contentType] of ['application/reports+json', 'application/json', 'text/plain'].entries()) {
      const response = await post(level3, contentType, `198.51.100.${20 + index}`);
      expect(response.status).toBe(204);
    }
    const samples = await cspSamples();
    expect(samples.find((sample) => sample.directive === 'worker-src' && sample.disposition === 'enforce')?.value).toBeGreaterThanOrEqual(3);
  });

  it('maps report-controlled directives and dispositions to the fixed whitelist', async () => {
    const response = await post(JSON.stringify({'csp-report': {
      'effective-directive': 'https://attacker.example/?token=cardinality-secret',
      disposition: 'https://attacker.example/?token=cardinality-secret',
    }}), 'application/csp-report', '198.51.100.30');
    expect(response.status).toBe(204);
    const samples = await cspSamples();
    expect(samples.some((sample) => sample.directive === 'unknown' && sample.disposition === 'enforce')).toBe(true);
    expect(samples.some((sample) => sample.directive.includes('attacker') || sample.disposition.includes('attacker'))).toBe(false);
  });

  it('logs only a sanitized operational event, never report URIs or samples', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const response = await post(JSON.stringify({'csp-report': {
        'document-uri': 'https://app.example/document?token=do-not-log-this',
        'blocked-uri': 'https://evil.example/payload?session=do-not-log-this',
        'source-file': 'https://app.example/private.js?token=do-not-log-this',
        'script-sample': 'do-not-log-this',
        'effective-directive': 'img-src',
      }}), 'application/csp-report', '198.51.100.40');
      expect(response.status).toBe(204);
      const output = log.mock.calls.map((call) => String(call[0])).join('\n');
      expect(output).toContain('/api/csp-report');
      expect(output).not.toContain('do-not-log-this');
      expect(output).not.toContain('blocked-uri');
      expect(output).not.toContain('document-uri');
      expect(output).not.toContain('source-file');
      expect(output).not.toContain('script-sample');
    } finally {
      log.mockRestore();
    }
  });

  it('rejects a body over 8 KiB', async () => {
    const response = await post(`{"csp-report":{"padding":"${'x'.repeat(8192)}"}}`, 'application/csp-report', '198.51.100.50');
    expect(response.status).toBe(413);
  });

  it('rate-limits repeated reports per client', async () => {
    const body = JSON.stringify({'csp-report': {'effective-directive': 'style-src'}});
    let last: Response | undefined;
    for (let index = 0; index < 40; index += 1) {
      last = await post(body, 'application/csp-report', '198.51.100.60');
      if (last.status === 429) break;
    }
    expect(last?.status).toBe(429);
    expect(last?.headers.get('retry-after')).toBe('1');
  });
});
