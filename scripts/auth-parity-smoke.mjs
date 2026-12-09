/**
 * JWT + OpenBao + S3 parity smoke.
 *
 * Boots a disposable Compose project with real Postgres, Redis, OpenBao, and
 * SeaweedFS, starts the built server JWT-only, and proves the production-shaped
 * auth path end to end. Ports are allocated dynamically on loopback, so this
 * never touches the documented development stack or another project's
 * containers.
 *
 * Run with: mise run ci:parity
 */
import {spawn, spawnSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {createTokenIssuer} from './lib/token-issuer.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE_FILE = path.join(ROOT, 'docker-compose.yml');
const SERVER_ENTRY = path.join(ROOT, 'packages/server/dist/index.js');
const ISSUER = 'https://issuer.parity.invalid';
const AUDIENCE = 'flowdoc-parity';
const S3_ACCESS_KEY = 'lexical';
const S3_SECRET_KEY = 'lexical-e2e-secret';
const S3_BUCKET = 'flowdoc-parity';

// A real 1x1 PNG; sharp validates it and the round-trip compares exact bytes.
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

function authHeader(token) {
  return token === undefined ? {} : {authorization: `Bearer ${token}`};
}

async function request(ctx, pathname, options = {}) {
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const headers = {...authHeader(options.token)};
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetchImpl(`${ctx.baseUrl}${pathname}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body === undefined ? {} : {body: JSON.stringify(options.body)}),
  });
  const text = await response.text();
  let body;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  return {body, headers: response.headers, status: response.status, text};
}

function assertStatus(response, expected, label) {
  if (response.status !== expected) {
    throw new Error(
      `${label}: expected ${expected}, got ${response.status} ${response.text}`,
    );
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function tamperSignature(token) {
  const parts = token.split('.');
  const signature = parts[2];
  if (parts.length !== 3 || signature === undefined || signature === '') {
    throw new Error('Unexpected token shape');
  }
  parts[2] = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  return parts.join('.');
}

/**
 * Side-effect-free plan used by the unit test. Each check receives the running
 * server base URL, a service-admin token, and a document-owner token.
 */
export function parityChecks() {
  return [
    {
      name: 'dev routes return 404',
      async run(ctx) {
        for (const token of [undefined, ctx.adminToken]) {
          for (const [pathname, method] of [
            ['/api/dev/token', 'POST'],
            ['/api/auth/config', 'GET'],
          ]) {
            const response = await request(ctx, pathname, {method, token});
            assertStatus(response, 404, `${method} ${pathname}`);
          }
        }
      },
    },
    {
      name: 'anonymous buckets return 401',
      async run(ctx) {
        const response = await request(ctx, '/api/buckets');
        assertStatus(response, 401, 'GET /api/buckets without a token');
      },
    },
    {
      name: 'forged token returns 401',
      async run(ctx) {
        const response = await request(ctx, '/api/buckets', {
          token: tamperSignature(ctx.adminToken),
        });
        assertStatus(response, 401, 'GET /api/buckets with a forged token');
      },
    },
    {
      name: 'valid token returns 200',
      async run(ctx) {
        const response = await request(ctx, '/api/buckets', {
          token: ctx.adminToken,
        });
        assertStatus(response, 200, 'GET /api/buckets with a valid token');
        assert(Array.isArray(response.body?.buckets), 'buckets response shape');
      },
    },
    {
      name: 'admin creates a bucket',
      async run(ctx) {
        const name = `parity-${process.pid}-${Date.now()}`;
        const response = await request(ctx, '/api/buckets', {
          body: {displayName: 'Parity bucket', name},
          method: 'POST',
          token: ctx.adminToken,
        });
        assertStatus(response, 201, 'POST /api/buckets');
        assert(response.body?.bucket?.name === name, 'created bucket name');
      },
    },
    {
      name: 'encrypted asset round-trip',
      async run(ctx) {
        const created = await request(ctx, '/api/buckets/default/documents', {
          body: {title: 'Parity asset'},
          method: 'POST',
          token: ctx.ownerToken,
        });
        assertStatus(created, 201, 'POST document');
        const documentId = created.body?.document?.id;
        assert(typeof documentId === 'string', 'created document id');

        const fetchImpl = ctx.fetchImpl ?? fetch;
        const upload = await fetchImpl(
          `${ctx.baseUrl}/api/documents/${documentId}/assets`,
          {
            body: PNG_BYTES,
            headers: {
              ...authHeader(ctx.ownerToken),
              'content-type': 'image/png',
            },
            method: 'POST',
          },
        );
        const uploadText = await upload.text();
        if (upload.status !== 201) {
          throw new Error(
            `POST asset: expected 201, got ${upload.status} ${uploadText}`,
          );
        }
        const uploaded = JSON.parse(uploadText);
        const assetId = uploaded?.asset?.id;
        assert(typeof assetId === 'string', 'uploaded asset id');

        const readFull = async () => {
          const read = await fetchImpl(
            `${ctx.baseUrl}/api/documents/${documentId}/assets/${assetId}?variant=full`,
            {headers: authHeader(ctx.ownerToken)},
          );
          if (read.status !== 200) {
            throw new Error(
              `GET asset: expected 200, got ${read.status} ${await read.text()}`,
            );
          }
          return {
            bytes: Buffer.from(await read.arrayBuffer()),
            mime: read.headers.get('content-type'),
          };
        };
        const first = await readFull();
        const second = await readFull();
        assert(first.mime?.startsWith('image/png') === true, 'asset mime type');
        assert(
          first.bytes.subarray(0, 8).equals(
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          ),
          'asset bytes are a PNG',
        );
        assert(first.bytes.length > 0, 'asset bytes are non-empty');
        assert(
          first.bytes.equals(second.bytes),
          'repeated reads of the stored asset differ',
        );
      },
    },
  ];
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function run(command, args, options = {}) {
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
      } else {
        reject(
          new Error(
            `${command} ${args.join(' ')} exited with ${
              signal ? `signal ${signal}` : `code ${code}`
            }`,
          ),
        );
      }
    });
  });
}

async function waitForHttp(url, label, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for ${label} at ${url}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

function composeOverride({dbPort, openbaoPort, redisPort, tokenDir, s3Port}) {
  return `services:
  db-e2e:
    ports: !override
      - "127.0.0.1:${dbPort}:5432"
  redis:
    ports: !override
      - "127.0.0.1:${redisPort}:6379"
  openbao:
    ports: !override
      - "127.0.0.1:${openbaoPort}:8200"
    volumes: !override
      - "${tokenDir}:/token:ro"
  seaweedfs:
    ports: !override
      - "127.0.0.1:${s3Port}:8333"
  openbao-init:
    volumes: !override
      - "${path.join(ROOT, 'docker/openbao/policy.hcl')}:/etc/openbao/policy.hcl:ro"
      - "${tokenDir}:/token"
`;
}

async function main() {
  if (!existsSync(SERVER_ENTRY)) {
    throw new Error('Build the server first: npm run build -w @lexical-collab/server');
  }

  const workDir = mkdtempSync(path.join(tmpdir(), 'flowdoc-parity-'));
  const tokenDir = path.join(workDir, 'token');
  mkdirSync(tokenDir, {recursive: true});
  const overrideFile = path.join(workDir, 'compose.override.yml');
  const project = `flowdoc-parity-${process.pid}-${Date.now()}`;
  const [dbPort, redisPort, openbaoPort, s3Port, apiPort, collabPort] =
    await Promise.all([
      freePort(),
      freePort(),
      freePort(),
      freePort(),
      freePort(),
      freePort(),
    ]);
  const wsHealthPort = await freePort();
  writeFileSync(
    overrideFile,
    composeOverride({dbPort, openbaoPort, redisPort, s3Port, tokenDir}),
  );

  const compose = [
    'compose',
    '-p',
    project,
    '--profile',
    'e2e',
    '-f',
    COMPOSE_FILE,
    '-f',
    overrideFile,
  ];
  const tokenFile = path.join(tokenDir, 'openbao-token');
  // The container writes tokenFile as its own user (0600); the host copy is
  // a separate file so the runner never has to overwrite container-owned
  // bytes it cannot open for write.
  const hostTokenFile = path.join(workDir, 'openbao-token.host');
  const auth = await createTokenIssuer({audience: AUDIENCE, issuer: ISSUER});
  let server;
  let shuttingDown = false;

  const childEnv = {...process.env};
  delete childEnv.AUTH_MODE;
  delete childEnv.AUTH_SERVICE_TOKEN;
  delete childEnv.ALLOW_UNSAFE_PUBLIC_DEV_AUTH;
  delete childEnv.AUTH_JWKS_URL;
  delete childEnv.AUTH_PUBLIC_KEY_FILE;

  const stopServer = async () => {
    if (server === undefined || server.exitCode !== null) {
      return;
    }
    server.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        server.kill('SIGKILL');
        resolve();
      }, 8_000);
      server.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  const teardown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await stopServer();
    try {
      await run('docker', [...compose, 'down', '-v', '--remove-orphans'], {
        stdio: 'ignore',
      });
    } catch {
      // Best effort: teardown must not mask the test result.
    }
    auth.cleanup();
    rmSync(workDir, {force: true, recursive: true});
  };

  const onSignal = (code) => {
    void teardown().finally(() => process.exit(code));
  };
  process.once('SIGINT', () => onSignal(130));
  process.once('SIGTERM', () => onSignal(143));

  try {
    await run('docker', [
      ...compose,
      'up',
      '-d',
      '--wait',
      'db-e2e',
      'redis',
      'openbao',
      'seaweedfs',
    ]);
    await run('docker', [...compose, 'run', '--rm', 'openbao-init']);
    // The init container writes the token 0600 as its own user. On CI the
    // runner uid differs from the container uid, so read it through the
    // OpenBao container (which mounts the same directory) and materialize a
    // host-side 0600 copy for the server.
    const tokenRead = spawnSync(
      'docker',
      [...compose, 'exec', '-T', 'openbao', 'cat', '/token/openbao-token'],
      {cwd: ROOT, encoding: 'utf8'},
    );
    const openBaoToken = (tokenRead.stdout ?? '').trim();
    if (tokenRead.status !== 0 || openBaoToken === '') {
      throw new Error(
        `OpenBao token could not be read: ${(tokenRead.stderr ?? '').trim()}`,
      );
    }
    writeFileSync(hostTokenFile, `${openBaoToken}\n`, {mode: 0o600});

    server = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env: {
        ...childEnv,
        API_BIND_HOST: '127.0.0.1',
        API_DOCS_ENABLED: 'false',
        API_PORT: String(apiPort),
        AUTH_AUDIENCE: AUDIENCE,
        AUTH_ISSUER: ISSUER,
        AUTH_PUBLIC_KEY_FILE: auth.publicKeyFile,
        AUTO_MIGRATE: 'true',
        COLLAB_BIND_HOST: '127.0.0.1',
        COLLAB_PORT: String(collabPort),
        CORS_ORIGIN: `http://127.0.0.1:${apiPort}`,
        DATABASE_URL: `postgres://lexical:lexical@127.0.0.1:${dbPort}/lexical`,
        DRAIN_DELAY_MS: '100',
        ENCRYPTION_ALLOW_LEGACY_PLAINTEXT: 'false',
        ENCRYPTION_PROVIDER: 'openbao',
        NODE_ENV: 'development',
        OPENBAO_ADDR: `http://127.0.0.1:${openbaoPort}`,
        OPENBAO_ALLOW_HTTP: 'true',
        OPENBAO_DOCUMENT_KEY: 'lexical-documents',
        OPENBAO_TOKEN_FILE: hostTokenFile,
        OPENBAO_TRANSIT_MOUNT: 'transit',
        REDIS_URL: `redis://127.0.0.1:${redisPort}`,
        S3_ACCESS_KEY_ID: S3_ACCESS_KEY,
        S3_AUTO_CREATE_BUCKET: 'true',
        S3_BUCKET,
        S3_ENDPOINT: `http://127.0.0.1:${s3Port}`,
        S3_FORCE_PATH_STYLE: 'true',
        S3_REGION: 'us-east-1',
        S3_SECRET_ACCESS_KEY: S3_SECRET_KEY,
        SHUTDOWN_TIMEOUT_MS: '5000',
        STORAGE_PROVIDER: 's3',
        WS_HEALTH_PORT: String(wsHealthPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const log = (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line !== '') console.log(`[parity] ${line}`);
      }
    };
    server.stdout.on('data', log);
    server.stderr.on('data', log);

    const baseUrl = `http://127.0.0.1:${apiPort}`;
    await waitForHttp(`${baseUrl}/api/health`, 'parity API');

    const ctx = {
      adminToken: await auth.mint({
        actor: {id: 'parity-admin', name: 'Parity Admin'},
        admin: true,
        bucket: 'default',
        role: 'owner',
        service: true,
      }),
      baseUrl,
      ownerToken: await auth.mint({
        actor: {id: 'parity-owner', name: 'Parity Owner'},
        bucket: 'default',
        role: 'owner',
      }),
    };

    for (const check of parityChecks()) {
      await check.run(ctx);
      console.log(`ok - ${check.name}`);
    }
    console.log('parity: all JWT + OpenBao + S3 checks passed');
  } finally {
    await teardown();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
