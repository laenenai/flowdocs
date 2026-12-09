import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export const DEFAULT_HARNESS_SERVICES = ['server-1', 'server-2', 'server-3'];

/**
 * Compose fragment that gives each FlowDoc instance the same per-run Ed25519
 * public key and explicit container binds. The private key stays in the
 * harness; every instance verifies tokens minted by that harness.
 */
export function authServiceBlocks(
  auth,
  services = DEFAULT_HARNESS_SERVICES,
) {
  return services
    .map(
      (name) => `
  ${name}:
    environment:
      AUTH_ISSUER: "${auth.issuer}"
      AUTH_AUDIENCE: "${auth.audience}"
      AUTH_PUBLIC_KEY_FILE: /run/flowdoc-auth/public.pem
      API_BIND_HOST: "0.0.0.0"
      COLLAB_BIND_HOST: "0.0.0.0"
    volumes:
      - ${auth.publicKeyFile}:/run/flowdoc-auth/public.pem:ro`,
    )
    .join('');
}

/** Writes a generated Compose override; never commit it. */
export function writeAuthOverride(
  file,
  auth,
  services = DEFAULT_HARNESS_SERVICES,
) {
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, `services:${authServiceBlocks(auth, services)}\n`);
  return file;
}

/** A collection/bucket administrator token for harness setup calls. */
export function adminToken(auth, extra = {}) {
  return auth.mint({
    actor: {id: 'harness-admin', name: 'Harness Admin'},
    bucket: 'default',
    role: 'owner',
    service: true,
    admin: true,
    ...extra,
  });
}

/** A bucket-scoped owner token for harness document creation. */
export function ownerToken(auth, actor = {id: 'harness-owner', name: 'Harness Owner'}) {
  return auth.mint({actor, bucket: 'default', role: 'owner'});
}
