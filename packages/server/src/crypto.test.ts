import {spawnSync} from 'node:child_process';

import {describe, expect, it, vi} from 'vitest';

import {
  assertStoredStatePolicy,
  decryptBuffer,
  decryptWithKey,
  encryptBuffer,
  encryptWithKey,
  encryptionContext,
  ENCRYPTION_SCHEME,
} from './crypto.js';
import {createLocalKeyProvider} from './crypto-local.js';
import {
  createOpenBaoKeyProvider,
  type FetchLike,
  type OpenBaoKeyProviderOptions,
} from './crypto-openbao.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';
const STATE_CONTEXT = encryptionContext(DOCUMENT_ID, 'state');

const localKey = Buffer.alloc(32, 0x11);
const otherLocalKey = Buffer.alloc(32, 0x22);

function localProvider(masterKey = localKey) {
  return createLocalKeyProvider({masterKey, nodeEnv: 'test'});
}

describe('local key provider', () => {
  it('round-trips plaintext through an AES-256-GCM envelope', async () => {
    const provider = localProvider();
    const plaintext = Buffer.from('hello encrypted document', 'utf8');

    const payload = await encryptBuffer(plaintext, STATE_CONTEXT, provider);
    expect(payload.algorithm).toBe('aes-256-gcm');
    expect(payload.nonce).toHaveLength(12);
    expect(payload.tag).toHaveLength(16);
    expect(payload.provider).toBe('local');
    expect(payload.ciphertext.equals(plaintext)).toBe(false);

    await expect(
      decryptBuffer(payload, STATE_CONTEXT, provider),
    ).resolves.toEqual(plaintext);
  });

  it('rejects tampered ciphertext', async () => {
    const provider = localProvider();
    const payload = await encryptBuffer(
      Buffer.from('tamper me'),
      STATE_CONTEXT,
      provider,
    );
    const ciphertext = Buffer.from(payload.ciphertext);
    ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff;

    await expect(
      decryptBuffer({...payload, ciphertext}, STATE_CONTEXT, provider),
    ).rejects.toThrow();
  });

  it('rejects a tampered authentication tag', async () => {
    const provider = localProvider();
    const payload = await encryptBuffer(
      Buffer.from('tamper me'),
      STATE_CONTEXT,
      provider,
    );
    const tag = Buffer.from(payload.tag);
    tag[0] = (tag[0] ?? 0) ^ 0xff;

    await expect(
      decryptBuffer({...payload, tag}, STATE_CONTEXT, provider),
    ).rejects.toThrow();
  });

  it('rejects the wrong AAD', async () => {
    const provider = localProvider();
    const payload = await encryptBuffer(
      Buffer.from('bound to document A'),
      STATE_CONTEXT,
      provider,
    );

    await expect(
      decryptBuffer(
        payload,
        encryptionContext(OTHER_DOCUMENT_ID, 'state'),
        provider,
      ),
    ).rejects.toThrow();

    await expect(
      decryptBuffer(payload, encryptionContext(DOCUMENT_ID, 'history'), provider),
    ).rejects.toThrow();
  });

  it('rejects a wrong key', async () => {
    const payload = await encryptBuffer(
      Buffer.from('wrong key'),
      STATE_CONTEXT,
      localProvider(),
    );

    await expect(
      decryptBuffer(payload, STATE_CONTEXT, localProvider(otherLocalKey)),
    ).rejects.toThrow();
  });

  it('uses a unique nonce and ciphertext for every encryption', async () => {
    const provider = localProvider();
    const plaintext = Buffer.from('same plaintext');
    const nonces = new Set<string>();
    const ciphertexts = new Set<string>();

    for (let index = 0; index < 32; index += 1) {
      const payload = await encryptBuffer(plaintext, STATE_CONTEXT, provider);
      nonces.add(payload.nonce.toString('base64'));
      ciphertexts.add(payload.ciphertext.toString('base64'));
      await expect(
        decryptBuffer(payload, STATE_CONTEXT, provider),
      ).resolves.toEqual(plaintext);
    }

    expect(nonces.size).toBe(32);
    expect(ciphertexts.size).toBe(32);
  });

  it('refuses to construct in production', () => {
    expect(() =>
      createLocalKeyProvider({masterKey: localKey, nodeEnv: 'production'}),
    ).toThrow(/production/);
  });

  it('fails startup when production is configured with the local provider', () => {
    const code =
      "import('./src/env.ts').then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); })";
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', code],
      {
        cwd: new URL('..', import.meta.url),
        encoding: 'utf8',
        env: {
          ...process.env,
          AUTH_AUDIENCE: 'lexical-collab',
          AUTH_ISSUER: 'https://app.example.test',
          AUTH_MODE: 'jwt',
          AUTH_PUBLIC_KEY_FILE: '/tmp/test-public.pem',
          AUTH_SERVICE_TOKEN: 'test-service-token',
          ENCRYPTION_PROVIDER: 'local',
          NODE_ENV: 'production',
        },
      },
    );

    expect(result.status).not.toBe(0);
    expect(String(result.stderr)).toContain(
      'ENCRYPTION_PROVIDER=local is not allowed when NODE_ENV=production',
    );
  });

  it('refuses a malformed master key', () => {
    expect(() =>
      createLocalKeyProvider({masterKey: Buffer.alloc(31), nodeEnv: 'test'}),
    ).toThrow(/32 bytes/);
  });
});

describe('OpenBao key provider', () => {
  function openBaoProvider(
    fetchImpl: FetchLike,
    overrides: Partial<OpenBaoKeyProviderOptions> = {},
  ) {
    const options: OpenBaoKeyProviderOptions = {
      address: 'https://bao.example.test/',
      fetchImpl,
      keyName: 'lexical-documents',
      nodeEnv: 'test',
      timeoutMs: 2500,
      token: 'test-token',
      transitMount: 'transit',
      ...overrides,
    };
    return createOpenBaoKeyProvider(options);
  }

  it('wraps and unwraps through the expected Transit paths and bodies', async () => {
    const dek = Buffer.alloc(32, 0x33);
    const calls: Array<{url: string; init: RequestInit}> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({url, init: init ?? {}});
      if (url.includes('/encrypt/')) {
        return new Response(
          JSON.stringify({
            data: {ciphertext: 'vault:v1:wrapped-dek', key_version: 7},
          }),
          {headers: {'content-type': 'application/json'}, status: 200},
        );
      }
      return new Response(
        JSON.stringify({data: {plaintext: dek.toString('base64')}}),
        {headers: {'content-type': 'application/json'}, status: 200},
      );
    });

    const provider = openBaoProvider(fetchImpl);
    const wrapped = await provider.wrapKey(dek, 'ignored-context');

    expect(wrapped).toEqual({
      wrapped: 'vault:v1:wrapped-dek',
      keyVersion: 7,
      provider: 'openbao',
    });
    expect(calls[0]?.url).toBe(
      'https://bao.example.test/v1/transit/encrypt/lexical-documents',
    );
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.redirect).toBe('error');
    expect(calls[0]?.init.headers).toMatchObject({
      'content-type': 'application/json',
      'X-Vault-Token': 'test-token',
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      plaintext: dek.toString('base64'),
    });

    await expect(
      provider.unwrapKey('vault:v1:wrapped-dek', 7, 'ignored-context'),
    ).resolves.toEqual(dek);
    expect(calls[1]?.url).toBe(
      'https://bao.example.test/v1/transit/decrypt/lexical-documents',
    );
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      ciphertext: 'vault:v1:wrapped-dek',
    });
  });

  it('fails closed and does not echo the token on an HTTP error', async () => {
    const fetchImpl = vi.fn(async () => new Response('denied', {status: 403}));
    const provider = openBaoProvider(fetchImpl);

    const error = await provider
      .wrapKey(Buffer.alloc(32, 0x44), 'context')
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/403/);
    expect((error as Error).message).not.toContain('test-token');
  });

  it('fails closed on a redirect without issuing a second request', async () => {
    const fetchImpl = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response('', {
          headers: {location: 'http://downgrade.example.test'},
          status: 307,
        }),
    );
    const provider = openBaoProvider(fetchImpl);

    await expect(
      provider.wrapKey(Buffer.alloc(32, 0x45), 'context'),
    ).rejects.toThrow(/307/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({redirect: 'error'});
  });

  it('rejects http:// by default', () => {
    expect(() =>
      openBaoProvider(vi.fn(), {
        address: 'http://bao.example.test',
        nodeEnv: 'test',
      }),
    ).toThrow(/https/);
  });

  it('allows http:// only with explicit non-production opt-in', () => {
    expect(() =>
      openBaoProvider(vi.fn(), {
        address: 'http://bao.example.test',
        allowInsecure: true,
        nodeEnv: 'test',
      }),
    ).not.toThrow();
  });

  it('rejects http:// in production even with the opt-in', () => {
    expect(() =>
      openBaoProvider(vi.fn(), {
        address: 'http://bao.example.test',
        allowInsecure: true,
        nodeEnv: 'production',
      }),
    ).toThrow(/production/);
  });

  it('accepts https://', () => {
    expect(() =>
      openBaoProvider(vi.fn(), {
        address: 'https://bao.example.test',
        nodeEnv: 'production',
      }),
    ).not.toThrow();
  });

  it('rejects non-http(s) schemes and URL credentials', () => {
    expect(() =>
      openBaoProvider(vi.fn(), {address: 'file:///etc/passwd'}),
    ).toThrow(/http/);
    expect(() =>
      openBaoProvider(vi.fn(), {
        address: 'https://user:pass@bao.example.test',
      }),
    ).toThrow(/credentials/);
  });
});

describe('environment encryption guards', () => {
  function runEnv(overrides: Record<string, string>): ReturnType<typeof spawnSync> {
    const code =
      "import('./src/env.ts').then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); })";
    return spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', code],
      {
        cwd: new URL('..', import.meta.url),
        encoding: 'utf8',
        env: {
          ...process.env,
          AUTH_AUDIENCE: 'lexical-collab',
          AUTH_ISSUER: 'https://app.example.test',
          AUTH_MODE: 'jwt',
          AUTH_PUBLIC_KEY_FILE: '/tmp/test-public.pem',
          AUTH_SERVICE_TOKEN: 'test-service-token',
          ENCRYPTION_PROVIDER: 'openbao',
          NODE_ENV: 'production',
          OPENBAO_ADDR: 'https://bao.example.test',
          OPENBAO_TOKEN: 'test-token',
          ...overrides,
        },
      },
    );
  }

  it('rejects OPENBAO_ALLOW_HTTP=true in production at startup', () => {
    const result = runEnv({OPENBAO_ALLOW_HTTP: 'true'});
    expect(result.status).not.toBe(0);
    expect(String(result.stderr)).toContain(
      'OPENBAO_ALLOW_HTTP is not allowed when NODE_ENV=production',
    );
  });

  it('rejects legacy plaintext opt-in in production at startup', () => {
    const result = runEnv({ENCRYPTION_ALLOW_LEGACY_PLAINTEXT: 'true'});
    expect(result.status).not.toBe(0);
    expect(String(result.stderr)).toContain(
      'ENCRYPTION_ALLOW_LEGACY_PLAINTEXT is not allowed when NODE_ENV=production',
    );
  });

  it('rejects non-boolean security flags', () => {
    const result = runEnv({
      ENCRYPTION_PROVIDER: 'local',
      NODE_ENV: 'test',
      OPENBAO_ALLOW_HTTP: 'yes',
    });
    expect(result.status).not.toBe(0);
    expect(String(result.stderr)).toContain(
      'OPENBAO_ALLOW_HTTP must be "true" or "false"',
    );
  });
});

describe('stored state policy', () => {
  it('rejects legacy plaintext in strict mode', () => {
    expect(() =>
      assertStoredStatePolicy(null, false, 'Document state'),
    ).toThrow(/migrate:encryption/);
  });

  it('accepts legacy plaintext only with explicit opt-in', () => {
    expect(assertStoredStatePolicy(null, true, 'Document state')).toBe(
      'legacy',
    );
  });

  it('rejects an unsupported encryption scheme', () => {
    expect(() =>
      assertStoredStatePolicy('aes-256-gcm-v0', false, 'Document state'),
    ).toThrow(/Unsupported/);
  });

  it('accepts the supported encryption scheme', () => {
    expect(
      assertStoredStatePolicy(ENCRYPTION_SCHEME, false, 'Document state'),
    ).toBe('encrypted');
  });
});

describe('direct AES-256-GCM AAD binding', () => {
  const dek = Buffer.alloc(32, 0x55);
  const plaintext = Buffer.from('direct AAD test', 'utf8');
  const stateContext = encryptionContext(DOCUMENT_ID, 'state', 1);

  it('round-trips with matching AAD', () => {
    const blob = encryptWithKey(dek, plaintext, stateContext);
    expect(decryptWithKey(dek, blob, stateContext)).toEqual(plaintext);
  });

  it('rejects the same document with a different content kind', () => {
    const blob = encryptWithKey(dek, plaintext, stateContext);
    expect(() =>
      decryptWithKey(
        dek,
        blob,
        encryptionContext(DOCUMENT_ID, 'history', 1),
      ),
    ).toThrow();
  });

  it('rejects the same kind with a different schema version', () => {
    const blob = encryptWithKey(dek, plaintext, stateContext);
    expect(() =>
      decryptWithKey(
        dek,
        blob,
        encryptionContext(DOCUMENT_ID, 'state', 2),
      ),
    ).toThrow();
  });

  it('rejects a tampered nonce', () => {
    const blob = encryptWithKey(dek, plaintext, stateContext);
    const nonce = Buffer.from(blob.nonce);
    nonce[0] = (nonce[0] ?? 0) ^ 0xff;
    expect(() =>
      decryptWithKey(dek, {...blob, nonce}, stateContext),
    ).toThrow();
  });

  it('rejects a tampered tag', () => {
    const blob = encryptWithKey(dek, plaintext, stateContext);
    const tag = Buffer.from(blob.tag);
    tag[0] = (tag[0] ?? 0) ^ 0xff;
    expect(() => decryptWithKey(dek, {...blob, tag}, stateContext)).toThrow();
  });

  it('rejects tampered ciphertext', () => {
    const blob = encryptWithKey(dek, plaintext, stateContext);
    const ciphertext = Buffer.from(blob.ciphertext);
    ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff;
    expect(() =>
      decryptWithKey(dek, {...blob, ciphertext}, stateContext),
    ).toThrow();
  });
});
