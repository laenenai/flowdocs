// Test-only helpers for building manifests and manifest JSON bytes.
// Production code must never import this file.

import type {
  FlowdocAssetEntry,
  FlowdocManifest,
  FlowdocSource,
} from './types.js';

export function makeSource(
  overrides: Partial<FlowdocSource> = {},
): FlowdocSource {
  return {
    documentId: '11111111-1111-4111-8111-111111111111',
    bucket: 'acme',
    key: 'contracts/2026/msa',
    title: 'Master services agreement',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T01:00:00.000Z',
    exportedAt: '2026-12-05T02:00:00.000Z',
    revision: 42,
    revisionSource: 'history',
    exportedBy: {id: 'user_123', name: 'Ada Lovelace'},
    ...overrides,
  };
}

export function makeAsset(
  overrides: Partial<FlowdocAssetEntry> = {},
): FlowdocAssetEntry {
  const id = '33333333-3333-4333-8333-333333333333';
  return {
    id,
    path: `assets/${id}.png`,
    mimeType: 'image/png',
    byteSize: 12_345,
    width: 800,
    height: 600,
    sha256:
      'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
    ...overrides,
  };
}

export function makeManifest(
  overrides: Partial<FlowdocManifest> = {},
): FlowdocManifest {
  return {
    format: 'flowdoc',
    formatVersion: 1,
    profile: 'archive',
    source: makeSource(),
    lexicalVersion: '0.54.0',
    nodeTypes: [
      {type: 'root', version: 1},
      {type: 'paragraph', version: 1},
      {type: 'text', version: 1},
    ],
    features: {
      images: true,
      pdfs: false,
      hostAnchors: false,
      blockIds: true,
      comments: true,
      pdfAnnotations: false,
      history: false,
      sealedBlocks: false,
    },
    requiredFeatures: ['images', 'blockIds', 'comments'],
    assets: [makeAsset()],
    comments: {included: true, file: 'comments.json', count: 2},
    // Legacy v1 archives had no annotations.json declaration.
    annotations: {included: false, file: null, count: 0},
    history: {included: false, file: null, versions: 0},
    checksumAlgorithm: 'sha256',
    checksums: {
      'document.json': `sha256:${'a'.repeat(64)}`,
      'comments.json': `sha256:${'b'.repeat(64)}`,
      'assets/33333333-3333-4333-8333-333333333333.png': `sha256:${'c'.repeat(64)}`,
    },
    warnings: [],
    ...overrides,
  };
}

/**
 * Serialized manifest JSON with shallow top-level `overrides` applied.
 * Overrides may add keys the valid manifest does not carry (for example a
 * bare `historyTruncated` or an unknown `extra` key).
 */
export function makeManifestBytes(
  overrides: Record<string, unknown> = {},
): Buffer {
  return Buffer.from(
    JSON.stringify({...makeManifest(), ...overrides}),
    'utf8',
  );
}
