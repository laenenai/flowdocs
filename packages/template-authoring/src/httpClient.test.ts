import {beforeEach, describe, expect, it, vi} from 'vitest';

import {TemplateAuthoringHttpError} from './errors.js';
import {createHttpTemplateAuthoringClient} from './httpClient.js';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});

const published = () => ({
  templateId: 't', version: '1.0.0', scope: 'bucket', bucket: 'acme',
  status: 'published', label: 'T', manifestHash: 'h', schemaVersion: 1,
});

describe('createHttpTemplateAuthoringClient', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const client = createHttpTemplateAuthoringClient({
    fetch: fetchMock,
    headers: () => ({'X-Test': 'yes'}),
    credentials: 'include',
  });

  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('validates with the source and format', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({valid: true, manifest: {}, manifestHash: 'h'}));
    const result = await client.validateTemplateSource({source: 'schema: 1', format: 'yaml'});
    expect(result.valid).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/api/templates/validate', expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      headers: expect.any(Headers),
      body: JSON.stringify({source: 'schema: 1', format: 'yaml'}),
    }));
  });

  it('returns valid:false instead of throwing for an invalid lint', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({valid: false, errors: [{path: '$.version', message: 'bad'}]}));
    await expect(client.validateTemplateSource({source: 'x', format: 'json'})).resolves.toEqual({
      valid: false, errors: [{path: '$.version', message: 'bad'}],
    });
  });

  it('publishes and sends bucket only for bucket scope', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(published(), 201));
    await client.publishTemplateSource({source: 'x', format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      source: 'x', format: 'json', scope: 'bucket', bucket: 'acme',
    });
  });

  it('omits the bucket for deployment scope publishes', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({...published(), scope: 'deployment', bucket: null}, 201));
    await client.publishTemplateSource({source: 'x', format: 'json', scope: 'deployment', bucket: 'acme'});
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      source: 'x', format: 'json', scope: 'deployment',
    });
  });

  it('sends the merged custom headers with a JSON content type on bodies', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(published(), 201));
    await client.publishTemplateSource({source: 'x', format: 'json', scope: 'deployment'});
    const init = fetchMock.mock.calls[0]?.[1];
    const headers = init?.headers as Headers;
    expect(headers.get('X-Test')).toBe('yes');
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('throws a typed error with code and details.errors', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      error: 'Template invalid', code: 'TemplateInvalid', details: {errors: [{path: '$.id', message: 'bad'}]},
    }, 422));
    await expect(client.publishTemplateSource({source: 'x', format: 'json', scope: 'deployment'}))
      .rejects.toMatchObject({status: 422, code: 'TemplateInvalid', errors: [{path: '$.id', message: 'bad'}]});
  });

  it('lists buckets from the buckets envelope', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({buckets: [{name: 'acme', displayName: 'Acme'}]}));
    await expect(client.listBuckets()).resolves.toEqual([{name: 'acme', displayName: 'Acme'}]);
    expect(fetchMock).toHaveBeenCalledWith('/api/buckets', expect.objectContaining({method: 'GET'}));
  });

  it('lists templates without a bucket query', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({templates: []}));
    await expect(client.listTemplates()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith('/api/templates', expect.objectContaining({method: 'GET'}));
  });

  it('lists templates with an encoded bucket query', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({templates: []}));
    await client.listTemplates('team a/b');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/templates?bucket=team%20a%2Fb');
  });

  it('encodes the template id and version in the detail path', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      templateId: 'acme x', version: '1.0 beta', scope: 'deployment', label: 'X', manifest: {},
    }));
    await expect(client.getTemplate('acme x', '1.0 beta')).resolves.toMatchObject({templateId: 'acme x'});
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/templates/acme%20x/versions/1.0%20beta');
  });

  it('strips trailing slashes from the base url and prefixes every path', async () => {
    const baseUrlClient = createHttpTemplateAuthoringClient({
      baseUrl: 'https://api.test//',
      fetch: fetchMock,
    });
    fetchMock.mockResolvedValueOnce(jsonResponse({templates: []}));
    await baseUrlClient.listTemplates();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.test/api/templates');
  });

  it('defaults credentials to same-origin when unset', async () => {
    const plainClient = createHttpTemplateAuthoringClient({fetch: fetchMock});
    fetchMock.mockResolvedValueOnce(jsonResponse({templates: []}));
    await plainClient.listTemplates();
    expect(fetchMock).toHaveBeenCalledWith('/api/templates', expect.objectContaining({
      credentials: 'same-origin',
    }));
  });

  it('turns a network failure into a status 0 typed error', async () => {
    fetchMock.mockRejectedValueOnce(new Error('boom'));
    const error = await client.listBuckets().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(TemplateAuthoringHttpError);
    expect(error).toMatchObject({status: 0, code: null, body: undefined, message: 'boom'});
  });

  it('turns a response body stream failure into a status 0 typed error', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: vi.fn().mockRejectedValue(new Error('stream broke')),
    } as unknown as Response);
    const error = await client.listBuckets().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(TemplateAuthoringHttpError);
    expect(error).toMatchObject({status: 0, code: null, body: undefined, message: 'stream broke'});
  });

  const successfulOperations = [
    ['listBuckets', () => client.listBuckets()],
    ['listTemplates', () => client.listTemplates('acme')],
    ['getTemplate', () => client.getTemplate('t', '1.0.0')],
    ['validateTemplateSource', () => client.validateTemplateSource({source: 'x', format: 'json'})],
    ['publishTemplateSource', () => client.publishTemplateSource({source: 'x', format: 'json', scope: 'bucket', bucket: 'acme'})],
  ] satisfies Array<[string, () => Promise<unknown>]>;

  it.each(successfulOperations)('rejects an empty success body for %s', async (_name, operation) => {
    fetchMock.mockResolvedValueOnce(new Response('', {status: 200}));
    const error = await operation().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(TemplateAuthoringHttpError);
    expect(error).toMatchObject({
      status: 0,
      code: null,
      body: undefined,
      message: expect.stringMatching(/empty/i),
    });
  });

  it('rejects malformed JSON in a success body with a typed error', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{not-json', {status: 200}));
    const error = await client.listBuckets().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(TemplateAuthoringHttpError);
    expect(error).toMatchObject({
      status: 0,
      code: null,
      body: undefined,
      message: expect.stringMatching(/JSON/i),
    });
  });

  const wrongShapeOperations = [
    ['listBuckets', () => client.listBuckets()],
    ['validateTemplateSource', () => client.validateTemplateSource({source: 'x', format: 'json'})],
  ] satisfies Array<[string, () => Promise<unknown>]>;

  describe.each(wrongShapeOperations)('%s', (_name, operation) => {
    it.each([
      ['null', null],
      ['array', []],
      ['scalar', 'scalar'],
    ])('rejects a %s success body with a typed error', async (_shape, body) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(body));
      const error = await operation().then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(TemplateAuthoringHttpError);
      expect(error).toMatchObject({
        status: 0,
        code: null,
        body: undefined,
        message: expect.stringMatching(/plain object/i),
      });
    });
  });
});
