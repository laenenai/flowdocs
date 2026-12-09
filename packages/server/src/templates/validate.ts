import {createHash} from 'node:crypto';

import type {TreeTemplateManifest} from './tree-manifest.js';

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, '\n').normalize('NFC');
}

function canonicalize(value: unknown): unknown {
  if (typeof value === 'string') {
    return normalizeText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (typeof value === 'object' && value !== null) {
    // Null-prototype avoids treating a literal "__proto__" key as the
    // prototype, which would silently drop it from the canonical JSON.
    const sorted = Object.create(null) as Record<string, unknown>;
    const entries = Object.keys(value).map((key) => ({
      key: normalizeText(key),
      value: (value as Record<string, unknown>)[key],
    }));
    entries.sort((left, right) =>
      left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.value === undefined) {
        continue;
      }
      sorted[entry.key] = canonicalize(entry.value);
    }
    return sorted;
  }
  return value;
}

/**
 * Canonical JSON: recursively sorted object keys, NFC strings and keys, and
 * LF line endings. Suitable as the preimage for SHA-256 digests.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value)) ?? 'null';
}

/** Stable SHA-256 of a tree manifest, independent of object key order. */
export function templateManifestHash(manifest: TreeTemplateManifest): string {
  return createHash('sha256')
    .update(canonicalJson(manifest), 'utf8')
    .digest('hex');
}
