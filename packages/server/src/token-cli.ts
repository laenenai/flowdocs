#!/usr/bin/env node
import {createPrivateKey, generateKeyPairSync, type KeyObject} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {parse as parseEnv} from 'dotenv';
import {createRemoteJWKSet, decodeJwt, importSPKI} from 'jose';

import {createJwtVerifier} from './auth-jwt.js';
import {accessTokenClaims, signAccessToken} from './auth-sign.js';
import type {DocumentRole} from './auth-types.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 900;
const DEFAULT_AUDIENCE = 'lexical-collab';
const DOCUMENT_ROLES: readonly DocumentRole[] = [
  'viewer',
  'commenter',
  'editor',
  'reviewer',
  'owner',
];
const VALUE_FLAGS = new Set([
  'bucket',
  'prefix',
  'role',
  'document',
  'name',
  'subject',
  'color',
  'template-role',
  'tree-grants',
  'node-roles',
  'ttl',
  'issuer',
  'audience',
  'signing-key-file',
  'jwks-url',
  'public-key-file',
  'init-issuer',
  'inspect',
  'verify',
]);
const BOOLEAN_FLAGS = new Set(['service', 'admin', 'json', 'help']);

export type TokenCliDeps = {
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  now?: () => number;
};

export type TokenCliOptions = {
  bucket?: string;
  prefix: string;
  role: DocumentRole;
  document?: string;
  name?: string;
  subject?: string;
  color?: string;
  templateRoles: Record<string, string[]>;
  treeGrants?: unknown;
  nodeRoles?: unknown;
  service: boolean;
  admin: boolean;
  ttlSeconds: number;
  issuer?: string;
  audience?: string;
  signingKeyFile?: string;
  jwksUrl?: string;
  publicKeyFile?: string;
  initIssuer?: string;
  inspect?: string;
  verify?: string;
  json: boolean;
  help: boolean;
};

function parseDuration(value: string): number {
  const match = /^(\d+)(s|m|h)?$/.exec(value.trim());
  if (match === null) {
    throw new Error(`Invalid duration: ${value}`);
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? 's';
  const seconds = unit === 'h' ? amount * 3600 : unit === 'm' ? amount * 60 : amount;
  if (!Number.isInteger(seconds) || seconds < 1) {
    throw new Error('Token TTL must be between 1 and 900 seconds');
  }
  if (seconds > MAX_TTL_SECONDS) {
    throw new Error('Token TTL must not exceed 15m (900 seconds)');
  }
  return seconds;
}

function parseJsonOrFile(value: string): unknown {
  if (value.startsWith('@')) {
    return JSON.parse(readFileSync(path.resolve(value.slice(1)), 'utf8'));
  }
  return JSON.parse(value);
}

function takeValue(argv: string[], index: number, flag: string): [string, number] {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`--${flag} requires a value`);
  }
  return [next, index + 1];
}

export function parseTokenArgs(argv: string[]): TokenCliOptions {
  const options: TokenCliOptions = {
    prefix: '',
    role: 'owner',
    templateRoles: {},
    service: false,
    admin: false,
    ttlSeconds: DEFAULT_TTL_SECONDS,
    json: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]!;
    if (!raw.startsWith('--')) {
      throw new Error(`Unexpected argument: ${raw}`);
    }
    const equals = raw.indexOf('=');
    const flag = raw.slice(2, equals === -1 ? undefined : equals);
    let value: string | undefined = equals === -1 ? undefined : raw.slice(equals + 1);

    if (VALUE_FLAGS.has(flag)) {
      if (value === undefined) {
        [value, index] = takeValue(argv, index, flag);
      }
    } else if (BOOLEAN_FLAGS.has(flag)) {
      if (value !== undefined) {
        throw new Error(`--${flag} does not take a value`);
      }
    } else {
      throw new Error(`Unknown option: --${flag}`);
    }

    switch (flag) {
      case 'bucket':
        options.bucket = value;
        break;
      case 'prefix':
        options.prefix = value!;
        break;
      case 'role':
        if (!DOCUMENT_ROLES.includes(value as DocumentRole)) {
          throw new Error(`Invalid role: ${value}`);
        }
        options.role = value as DocumentRole;
        break;
      case 'document':
        options.document = value;
        break;
      case 'name':
        options.name = value;
        break;
      case 'subject':
        options.subject = value;
        break;
      case 'color':
        options.color = value;
        break;
      case 'template-role': {
        const separator = value!.indexOf('=');
        if (separator <= 0) {
          throw new Error('--template-role expects <templateId>=<role,role>');
        }
        const templateId = value!.slice(0, separator);
        const roles = value!
          .slice(separator + 1)
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== '');
        options.templateRoles[templateId] = roles;
        break;
      }
      case 'tree-grants':
        options.treeGrants = parseJsonOrFile(value!);
        break;
      case 'node-roles':
        options.nodeRoles = parseJsonOrFile(value!);
        break;
      case 'service':
        options.service = true;
        break;
      case 'admin':
        options.admin = true;
        break;
      case 'ttl':
        options.ttlSeconds = parseDuration(value!);
        break;
      case 'issuer':
        options.issuer = value;
        break;
      case 'audience':
        options.audience = value;
        break;
      case 'signing-key-file':
        options.signingKeyFile = value;
        break;
      case 'jwks-url':
        options.jwksUrl = value;
        break;
      case 'public-key-file':
        options.publicKeyFile = value;
        break;
      case 'init-issuer':
        options.initIssuer = value;
        break;
      case 'inspect':
        options.inspect = value;
        break;
      case 'verify':
        options.verify = value;
        break;
      case 'json':
        options.json = true;
        break;
      case 'help':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option: --${flag}`);
    }
  }

  if (options.admin && !options.service) {
    throw new Error('--admin requires --service');
  }

  return options;
}

function loadEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = {...env};
  for (const file of ['.env', '.env.app']) {
    const filePath = path.join(ROOT, file);
    if (!existsSync(filePath)) {
      continue;
    }
    const parsed = parseEnv(readFileSync(filePath));
    for (const [key, value] of Object.entries(parsed)) {
      if (result[key] === undefined) {
        result[key] = value;
      }
    }
  }
  return result;
}

function resolveSigningKeyFile(
  options: TokenCliOptions,
  env: NodeJS.ProcessEnv,
): string {
  const candidate = options.signingKeyFile ??
    env.FLOWDOC_TOKEN_SIGNING_KEY_FILE ??
    env.BFF_SIGNING_KEY_FILE ??
    path.join(ROOT, '.data/flowdoc-app-signing-key.pem');
  const resolved = path.resolve(candidate);
  if (!existsSync(resolved)) {
    throw new Error(
      `Signing key not found: ${resolved}; pass --signing-key-file or run --init-issuer`,
    );
  }
  return resolved;
}

function loadPrivateKey(file: string): KeyObject {
  return createPrivateKey(readFileSync(file));
}

function defaultSubject(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return `cli:${slug === '' ? 'user' : slug}`;
}

function writeJson(stdout: (line: string) => void, value: unknown): void {
  stdout(JSON.stringify(value, null, 2));
}

function initIssuer(dir: string, stdout: (line: string) => void): void {
  const target = path.resolve(dir);
  mkdirSync(target, {recursive: true});
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const privateKeyFile = path.join(target, 'private.pem');
  const publicKeyFile = path.join(target, 'public.pem');
  writeFileSync(privateKeyFile, privateKey.export({type: 'pkcs8', format: 'pem'}), {
    mode: 0o600,
  });
  writeFileSync(publicKeyFile, publicKey.export({type: 'spki', format: 'pem'}));
  writeJson(stdout, {privateKeyFile, publicKeyFile});
}

export async function runTokenCli(
  argv: string[],
  deps: TokenCliDeps = {},
): Promise<void> {
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const options = parseTokenArgs(argv);

  if (options.help) {
    stdout(
      'Usage: flowdoc-token --bucket <name> --name <name> [--role owner] ' +
        '[--ttl 5m] [--service] [--admin] [--json]',
    );
    return;
  }

  if (options.initIssuer !== undefined) {
    initIssuer(options.initIssuer, stdout);
    return;
  }

  if (options.jwksUrl !== undefined && options.inspect === undefined && options.verify === undefined) {
    throw new Error('--jwks-url is only valid with --inspect or --verify');
  }

  if (options.inspect !== undefined) {
    writeJson(stdout, decodeJwt(options.inspect));
    return;
  }

  const env = loadEnvironment(deps.env ?? process.env);
  const issuer = options.issuer ?? env.AUTH_ISSUER;
  const audience = options.audience ?? env.AUTH_AUDIENCE ?? DEFAULT_AUDIENCE;

  if (options.verify !== undefined) {
    let key;
    if (options.jwksUrl !== undefined) {
      key = createRemoteJWKSet(new URL(options.jwksUrl));
    } else if (options.publicKeyFile !== undefined) {
      key = await importSPKI(readFileSync(options.publicKeyFile, 'utf8'), 'Ed25519');
    } else {
      throw new Error('--verify requires --jwks-url or --public-key-file');
    }
    if (issuer === undefined || issuer === '') {
      throw new Error('--issuer or AUTH_ISSUER is required to verify a token');
    }
    const claims = await createJwtVerifier({audience, issuer, key})(options.verify);
    writeJson(stdout, claims);
    return;
  }

  if (options.name === undefined || options.name.trim() === '') {
    throw new Error('--name is required');
  }
  if (options.document !== undefined && options.document.trim() === '') {
    throw new Error('--document must not be empty');
  }
  if (options.document !== undefined) {
    // The CLI has no document source of truth, so it cannot prove that an
    // explicit bucket/prefix matches the document. Reject the combination
    // instead of silently minting a token with a broader or unusable scope.
    if (options.bucket !== undefined) {
      throw new Error(
        '--document cannot be combined with --bucket: the document bucket cannot be verified without a document source',
      );
    }
    if (options.prefix !== '') {
      throw new Error(
        '--document cannot be combined with --prefix: the document prefix cannot be verified without a document source',
      );
    }
  } else if (options.bucket === undefined || options.bucket.trim() === '') {
    throw new Error('--bucket is required');
  }
  if (issuer === undefined || issuer.trim() === '') {
    throw new Error('--issuer or AUTH_ISSUER is required');
  }

  const privateKey = loadPrivateKey(resolveSigningKeyFile(options, env));
  const subject = options.subject ?? defaultSubject(options.name);
  const now = deps.now?.() ?? Date.now();
  const bucket = options.document === undefined ? options.bucket! : 'default';
  const input = {
    actor: {
      id: subject,
      name: options.name,
      ...(options.color === undefined ? {} : {color: options.color}),
    },
    bucket,
    prefix: options.prefix,
    prefix: options.prefix,
    role: options.role,
    ...(options.document === undefined ? {} : {documentId: options.document}),
    ...(Object.keys(options.templateRoles).length === 0
      ? {}
      : {templateRoles: options.templateRoles}),
    ...(options.treeGrants === undefined ? {} : {treeGrants: options.treeGrants}),
    ...(options.nodeRoles === undefined ? {} : {nodeRoles: options.nodeRoles}),
    service: options.service,
    admin: options.admin,
    issuer,
    audience,
    ttlSeconds: options.ttlSeconds,
    nowSeconds: Math.floor(now / 1000),
  };
  const token = await signAccessToken(input, privateKey);

  if (options.json) {
    const claims = accessTokenClaims(input);
    writeJson(stdout, {
      token,
      claims,
      expiresAt: new Date((claims.exp as number) * 1000).toISOString(),
    });
    return;
  }

  stdout(token);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  try {
    await runTokenCli(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  void main();
}
