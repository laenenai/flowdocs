import {beforeEach, describe, expect, it} from 'vitest';

import {
  metrics,
  recordPdfCspReport,
  recordPdfOom,
  recordPdfParseFailure,
  recordPdfWorkerCrash,
  type PdfCspDirective,
} from './metrics.js';

async function sample(name: string, labels: Record<string, string> = {}): Promise<number> {
  const scrape = await metrics.registry.metrics();
  const line = scrape.split('\n').find((candidate) =>
    candidate.startsWith(`${name}{`) &&
    Object.entries(labels).every(([key, value]) => candidate.includes(`${key}="${value}"`)),
  );
  return line === undefined ? 0 : Number(line.slice(line.lastIndexOf(' ') + 1));
}

beforeEach(() => {
  metrics.pdfParseFailures.reset();
  metrics.pdfWorkerCrashes.reset();
  metrics.pdfOom.reset();
  metrics.pdfCspReports.reset();
});

describe('PDF metrics', () => {
  it('increments parse failures only with the fixed reason labels', async () => {
    for (const reason of ['malformed', 'too_many_pages', 'timeout', 'worker', 'busy'] as const) {
      recordPdfParseFailure(reason);
      expect(await sample('flowdoc_pdf_parse_failures_total', {reason})).toBe(1);
    }
    expect(() => recordPdfParseFailure('document-secret-id' as never)).toThrow(/label/i);
  });

  it('increments worker crashes and OOM with bounded kinds', async () => {
    for (const kind of ['error', 'exit', 'messageerror', 'fatal'] as const) {
      recordPdfWorkerCrash(kind);
      expect(await sample('flowdoc_pdf_worker_crashes_total', {kind})).toBe(1);
    }
    expect(() => recordPdfWorkerCrash('actor-secret-id' as never)).toThrow(/label/i);
    recordPdfOom();
    expect(await sample('flowdoc_pdf_oom_total')).toBe(1);
  });

  it('increments CSP reports with the directive and disposition whitelist', async () => {
    const directives: PdfCspDirective[] = ['script-src', 'worker-src', 'connect-src', 'img-src', 'style-src', 'default-src', 'unknown'];
    for (const directive of directives) {
      recordPdfCspReport({directive, disposition: 'enforce'});
      recordPdfCspReport({directive, disposition: 'report'});
    }
    expect(await sample('flowdoc_pdf_csp_reports_total', {directive: 'script-src', disposition: 'report'})).toBe(1);
    expect(() => recordPdfCspReport({directive: 'https://secret.example', disposition: 'enforce'})).toThrow(/label/i);
    expect(() => recordPdfCspReport({directive: 'script-src', disposition: 'arbitrary'})).toThrow(/label/i);
  });
});
