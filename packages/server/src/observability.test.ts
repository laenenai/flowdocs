import {describe, expect, it, vi} from 'vitest';

import {operationalError,sanitizeOperationalEvent, sanitizeOperationalJson} from './observability.js';
import {assertSafeMetricLabels} from './metrics.js';

describe('central operational redaction', () => {
  it('returns only the strict low-cardinality event fields', () => {
    expect(sanitizeOperationalEvent({
      at: '2026-12-08T00:00:00.000Z', region: 'eu-west-1', routeId: '/api/documents/:id',
      statusClass: '4xx', latencyBucket: '100-249ms', errorCode: 'TreeForbidden', result: 'denied',
      authorization: 'Bearer secret', nested: {cookie: 'session=secret', text: '私人 quote'},
      rawError: new Error('postgres password=secret'),
    })).toEqual({
      at: '2026-12-08T00:00:00.000Z', region: 'eu-west-1', routeId: '/api/documents/:id',
      statusClass: '4xx', latencyBucket: '100-249ms', errorCode: 'TreeForbidden', result: 'denied',
    });
  });

  it.each([
    '0b7b6f6a98a14f279e8a111111111111',
    'a'.repeat(64),
    'UserSuppliedError',
  ])('rejects a non-allowlisted operational error code: %s',(errorCode) => {
    expect(sanitizeOperationalEvent({errorCode}).errorCode).toBeUndefined();
  });

  it('cannot leak raw errors or document identifiers through the operational error sink', () => {
    const write = vi.spyOn(console,'log').mockImplementation(() => undefined);
    operationalError('InternalError','/api/documents/0b7b6f6a-98a1-4f27-9e8a-111111111111');
    const output = write.mock.calls.map((call) => String(call[0])).join('\n');
    expect(output).not.toMatch(/0b7b6f6a|postgres|password|Bearer|Error:/i);
    expect(output).toContain('InternalError');
    write.mockRestore();
  });

  it('drops prototypes, encoded URLs, Unicode text, manifests, comments, and DB details by default', () => {
    const polluted = JSON.parse('{"__proto__":{"region":"attacker","authorization":"Bearer x"},"routeId":"https://x/y?token=s","result":{"text":"comment"}}');
    const result = sanitizeOperationalEvent(polluted);
    expect(result.region).toBe('unknown');
    expect(result.routeId).toBe('unknown');
    expect(result.result).toBe('failure');
    const output = sanitizeOperationalJson({value: polluted, headers: {cookie: 'x'}, support: '秘密'});
    expect(output).not.toMatch(/Bearer|cookie|secret|attacker|私人|comment|https:\/\/x|postgres|manifest|__proto__/i);
    expect(Object.getPrototypeOf(JSON.parse(output))).toBe(Object.prototype);
  });
});

describe('metric cardinality guard', () => {
  it('accepts static operation labels only', () => {
    expect(() => assertSafeMetricLabels({method: 'POST', route: '/api/documents/:id', status: '403'})).not.toThrow();
    expect(() => assertSafeMetricLabels({outcome: 'denied', dependency: 'postgres'})).not.toThrow();
  });

  it.each([
    {documentId: '0b7b6f6a-98a1-4f27-9e8a-111111111111'},
    {route: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'},
    {outcome: '4d02f50f2d5cb242409dd36e1a8990cf37e3a3dcd7c887ae78f54e4becc05f2c'},
    {principal: 'user-1'}, {route: '/api/documents/0b7b6f6a-98a1-4f27-9e8a-111111111111'},
  ])('rejects identifier/hash or user-controlled labels: %j', (labels) => {
    expect(() => assertSafeMetricLabels(labels as unknown as Record<string,string>)).toThrow(/metric/i);
  });
});
