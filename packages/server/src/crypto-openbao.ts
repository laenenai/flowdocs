import {readFile} from 'node:fs/promises';

import type {KeyProvider, WrappedKey} from './crypto-types.js';

const KEY_BYTES = 32;

type FetchInit = RequestInit & {dispatcher?: unknown};
export type FetchLike = (
  input: string,
  init?: FetchInit,
) => Promise<Response>;

export type OpenBaoKeyProviderOptions = {
  /** Base URL such as https://openbao.internal:8200. */
  address: string;
  /** Transit key name, for example lexical-documents. */
  keyName: string;
  /** Transit engine mount. Defaults to `transit`. */
  transitMount?: string;
  /** Static token for local development. Prefer tokenFile in production. */
  token?: string;
  /** File written by the OpenBao agent; re-read on every request. */
  tokenFile?: string;
  /** Per-request timeout. Defaults to 5000ms. */
  timeoutMs?: number;
  /** Optional PEM CA bundle for a private OpenBao certificate. */
  caFile?: string;
  /** Defaults to NODE_ENV. HTTP is always rejected in production. */
  nodeEnv?: string;
  /** Explicit non-production opt-in for plaintext http:// OpenBao URLs. */
  allowInsecure?: boolean;
  /** Test seam. Defaults to global fetch. */
  fetchImpl?: FetchLike;
};

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}

function decodeDek(value: unknown): Buffer {
  if (typeof value !== 'string' || value === '') {
    throw new Error('OpenBao returned an invalid plaintext value');
  }
  const dek = Buffer.from(value, 'base64');
  if (dek.length !== KEY_BYTES) {
    throw new Error('OpenBao returned an invalid DEK length');
  }
  return dek;
}

function readKeyVersion(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : 1;
}

/**
 * OpenBao Transit provider. Wrapped DEKs never leave the service as raw key
 * material; only ciphertext and a key version are persisted.
 */
export function createOpenBaoKeyProvider(
  options: OpenBaoKeyProviderOptions,
): KeyProvider {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const allowInsecure = options.allowInsecure === true;
  const keyName = options.keyName.trim();
  const mount = trimSlashes(options.transitMount?.trim() || 'transit');
  const timeoutMs = options.timeoutMs ?? 5000;
  const rawAddress = options.address.trim();

  if (rawAddress === '') {
    throw new Error('OPENBAO_ADDR is required when ENCRYPTION_PROVIDER=openbao');
  }

  let parsedAddress: URL;
  try {
    parsedAddress = new URL(rawAddress);
  } catch {
    throw new Error('OPENBAO_ADDR must be a valid absolute URL');
  }
  if (
    parsedAddress.protocol !== 'https:' &&
    parsedAddress.protocol !== 'http:'
  ) {
    throw new Error('OPENBAO_ADDR must use http:// or https://');
  }
  if (
    parsedAddress.username !== '' ||
    parsedAddress.password !== '' ||
    parsedAddress.search !== '' ||
    parsedAddress.hash !== ''
  ) {
    throw new Error('OPENBAO_ADDR must not contain credentials, query, or fragment');
  }
  if (parsedAddress.protocol === 'http:') {
    // A plaintext URL would expose X-Vault-Token and wrapped DEKs on the
    // network. Production never allows it, even with an explicit opt-in.
    if (nodeEnv === 'production') {
      throw new Error('OPENBAO_ADDR must use https:// when NODE_ENV=production');
    }
    if (!allowInsecure) {
      throw new Error(
        'OPENBAO_ADDR must use https://; set OPENBAO_ALLOW_HTTP=true only for non-production development',
      );
    }
  }
  const address = parsedAddress.toString().replace(/\/+$/, '');

  if (keyName === '') {
    throw new Error(
      'OPENBAO_DOCUMENT_KEY is required when ENCRYPTION_PROVIDER=openbao',
    );
  }
  if (timeoutMs <= 0) {
    throw new Error('OPENBAO_TIMEOUT_MS must be a positive integer');
  }
  if (!options.token && !options.tokenFile) {
    throw new Error(
      'OPENBAO_TOKEN_FILE or OPENBAO_TOKEN is required when ENCRYPTION_PROVIDER=openbao',
    );
  }

  const fetchImpl: FetchLike =
    options.fetchImpl ??
    ((input, init) => globalThis.fetch(input, init as RequestInit));

  let dispatcherPromise: Promise<unknown> | null = null;
  function getDispatcher(): Promise<unknown> {
    if (options.caFile === undefined || options.caFile === '') {
      return Promise.resolve(undefined);
    }
    dispatcherPromise ??= readFile(options.caFile, 'utf8').then(async (ca) => {
      const {Agent} = await import('undici');
      return new Agent({connect: {ca}});
    });
    return dispatcherPromise;
  }

  async function readToken(): Promise<string> {
    if (options.tokenFile !== undefined && options.tokenFile !== '') {
      const token = (await readFile(options.tokenFile, 'utf8')).trim();
      if (token === '') {
        throw new Error('OpenBao token file is empty');
      }
      return token;
    }
    if (options.token !== undefined && options.token.trim() !== '') {
      return options.token.trim();
    }
    throw new Error('OpenBao token is not configured');
  }

  async function transit(
    operation: 'encrypt' | 'decrypt',
    body: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const token = await readToken();
    const dispatcher = await getDispatcher();
    const url = `${address}/v1/${mount}/${operation}/${encodeURIComponent(keyName)}`;

    const init: FetchInit = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Vault-Token': token,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (dispatcher !== undefined) {
      init.dispatcher = dispatcher;
    }

    const response = await fetchImpl(url, init);
    if (!response.ok) {
      // Never include the token or response body; both can be sensitive.
      throw new Error(`OpenBao transit ${operation} failed (${response.status})`);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error(`OpenBao transit ${operation} returned invalid JSON`);
    }
    const data = (parsed as {data?: unknown}).data;
    if (data === null || typeof data !== 'object') {
      throw new Error(`OpenBao transit ${operation} returned no data`);
    }
    return data as Record<string, unknown>;
  }

  return {
    async wrapKey(dek: Buffer, _context: string): Promise<WrappedKey> {
      if (!Buffer.isBuffer(dek) || dek.length !== KEY_BYTES) {
        throw new Error('DEK must be exactly 32 bytes');
      }
      const data = await transit('encrypt', {
        plaintext: dek.toString('base64'),
      });
      const wrapped = data.ciphertext;
      if (typeof wrapped !== 'string' || wrapped === '') {
        throw new Error('OpenBao transit encrypt returned no ciphertext');
      }
      return {
        wrapped,
        keyVersion: readKeyVersion(data.key_version),
        provider: 'openbao',
      };
    },

    async unwrapKey(
      wrapped: string,
      _keyVersion: number,
      _context: string,
    ): Promise<Buffer> {
      if (typeof wrapped !== 'string' || wrapped === '') {
        throw new Error('Invalid OpenBao wrapped key');
      }
      const data = await transit('decrypt', {ciphertext: wrapped});
      return decodeDek(data.plaintext);
    },
  };
}
