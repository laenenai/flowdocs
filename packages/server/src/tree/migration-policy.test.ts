import {generateKeyPairSync, sign} from 'node:crypto';

import {afterEach, describe, expect, it} from 'vitest';

import {
  DEFAULT_TREE_MANIFEST,
  OWNER_ONLY_MIGRATION_TREE_MANIFEST,
} from '../templates/default-tree.js';
import {templateManifestHash} from '../templates/validate.js';
import type {TreeNodeRow} from './types.js';
import {TREE_CAPABILITIES} from './types.js';
import {
  LEGACY_MIGRATION_EVIDENCE_ALGORITHM,
  LEGACY_MIGRATION_EVIDENCE_AUDIENCE,
  LEGACY_MIGRATION_EVIDENCE_ISSUER,
  legacyMigrationEvidenceEnvelope,
  planExactMigrationDiff,
  planLegacyMigration,
  TreeMigrationEvidenceError,
  TreeMigrationUnrepresentableError,
  type SignedLegacyMigrationEvidence,
} from './migration-policy.js';

const {privateKey, publicKey} = generateKeyPairSync('ed25519');
const pem = publicKey.export({type: 'spki', format: 'pem'}).toString();
const previousKey = process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY;
process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = pem;
afterEach(() => {
  process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = pem;
});

function row(id: string, parentId: string | null, acl: TreeNodeRow['acl']): TreeNodeRow {
  return {
    id, documentId: 'tree', parentId, position: 0, kind: 'section', label: id,
    contentDocumentId: `content-${id}`, content: null, placementKey: null,
    sectionTypeKey: null, acl,
  };
}

const ACL = Object.fromEntries(
  Object.entries(DEFAULT_TREE_MANIFEST.acl).map(([role, value]) => [role, [...value.capabilities]]),
);
const equivalent = [row('root', null, ACL)];

function evidence(
  assignments: SignedLegacyMigrationEvidence['assignments'] = [],
  overrides: Partial<SignedLegacyMigrationEvidence> = {},
  key = privateKey,
): SignedLegacyMigrationEvidence {
  const unsigned = {
    issuer: LEGACY_MIGRATION_EVIDENCE_ISSUER,
    audience: LEGACY_MIGRATION_EVIDENCE_AUDIENCE,
    algorithm: LEGACY_MIGRATION_EVIDENCE_ALGORITHM,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    assignments,
    ...overrides,
    signature: '',
  };
  const signature = sign(
    null,
    Buffer.from(legacyMigrationEvidenceEnvelope(unsigned)),
    key,
  ).toString('base64url');
  return {...unsigned, signature};
}

function plan(rows = equivalent, externalEvidence?: SignedLegacyMigrationEvidence) {
  return planLegacyMigration({
    rows,
    defaultManifest: DEFAULT_TREE_MANIFEST,
    ownerOnlyManifest: OWNER_ONLY_MIGRATION_TREE_MANIFEST,
    ...(externalEvidence === undefined ? {} : {externalEvidence}),
  });
}

describe('legacy migration effective-principal policy', () => {
  it('adopts the default only when every base-role capability and visibility cell is exactly equal', () => {
    const result = plan();
    expect(result.target).toEqual({
      id: DEFAULT_TREE_MANIFEST.id,
      version: DEFAULT_TREE_MANIFEST.version,
      manifestHash: templateManifestHash(DEFAULT_TREE_MANIFEST),
    });
    expect(result.diff.nodes).toHaveLength(5);
    expect(result.diff.nodes.map((cell) => cell.principal)).toEqual([
      'role:commenter', 'role:editor', 'role:owner', 'role:reviewer', 'role:viewer',
    ]);
    for (const cell of result.diff.nodes) {
      expect(cell.old).toEqual([...cell.old].sort());
      expect(cell.next).toEqual(cell.old);
      expect(cell.oldVisible).toBe(true);
      expect(cell.nextVisible).toBe(true);
      expect(cell.gained).toEqual([]);
      expect(cell.lost).toEqual([]);
    }
    expect(result.diffHash).toMatch(/^[0-9a-f]{64}$/);
    expect(plan().diffHash).toBe(result.diffHash);
  });

  it('rejects a restrictive difference for the default and selects owner-only without residual gains', () => {
    const restricted = row('root', null, {...ACL, editor: []});
    const result = plan([restricted]);
    expect(result.target.id).toBe(OWNER_ONLY_MIGRATION_TREE_MANIFEST.id);
    const viewer = result.diff.nodes.find((cell) => cell.principal === 'role:viewer')!;
    expect(viewer.old).toEqual(['read']);
    expect(viewer.next).toEqual([]);
    expect(viewer.oldVisible).toBe(true);
    expect(viewer.nextVisible).toBe(false);
    expect(viewer.lost).toEqual(['read']);
    expect(result.diff.nodes.every((cell) => cell.gained.length === 0)).toBe(true);
    expect(result.diff.nodes.find((cell) => cell.principal === 'role:owner')?.next)
      .toEqual([...TREE_CAPABILITIES].sort());
  });

  it('compares full ancestor visibility, even when a child has a named legacy grant', () => {
    const result = plan([
      row('root', null, {...ACL, viewer: [], contributor: ['read']}),
      row('child', 'root', {...ACL, contributor: []}),
      row('grandchild', 'child', {...ACL, contributor: ['comment', 'review']}),
    ]);
    const cells = result.diff.nodes.filter((cell) => cell.principal === 'role:contributor');
    expect(cells).toHaveLength(3);
    expect(cells.every((cell) => cell.oldVisible)).toBe(false);
    expect(cells.find((cell) => cell.nodeId === 'root')?.oldVisible).toBe(true);
    expect(cells.find((cell) => cell.nodeId === 'child')?.oldVisible).toBe(false);
    expect(cells.find((cell) => cell.nodeId === 'grandchild')?.oldVisible).toBe(false);
    expect(cells.find((cell) => cell.nodeId === 'grandchild')?.old).toEqual([]);
  });

  it('expands old implications before comparison instead of inventing a capability loss', () => {
    const impliedOnly = row('root', null, {
      ...ACL,
      editor: ['edit'], // legacy edit implies read/comment; exact target lists all three.
    });
    expect(plan([impliedOnly]).target.id).toBe(DEFAULT_TREE_MANIFEST.id);
  });

  it('expands every verified actor assignment and rejects tampering, expiry, and wrong envelopes', () => {
    const assignments = [{principalId: 'actor-a', role: 'viewer' as const, nodeRoles: {root: ['contributor']}}];
    const rows = [row('root', null, {...ACL, contributor: ['read']})];
    const accepted = plan(rows, evidence(assignments));
    expect(accepted.diff.nodes.some((cell) => cell.principal === 'actor:actor-a')).toBe(true);
    for (const invalid of [
      evidence(assignments, {issuer: 'unknown'}),
      evidence(assignments, {audience: 'unknown'}),
      evidence(assignments, {algorithm: 'HS256'}),
      evidence(assignments, {expiresAt: Math.floor(Date.now() / 1000) - 1}),
      {...evidence(assignments), signature: 'forged'},
    ]) {
      expect(() => plan(rows, invalid)).toThrow(TreeMigrationEvidenceError);
    }
    expect(() => plan(rows, {
      ...evidence(assignments),
      assignments: [{principalId: 'actor-a', role: 'owner', nodeRoles: {missing: ['contributor']}}],
    })).toThrow();
  });

  it('fails closed when the evidence key is absent/invalid or assignments are malformed', () => {
    const signed = evidence([{principalId: 'actor-a', role: 'viewer'}]);
    process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = '';
    expect(() => plan(equivalent, signed)).toThrow(TreeMigrationEvidenceError);
    process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = 'not a key';
    expect(() => plan(equivalent, signed)).toThrow(TreeMigrationEvidenceError);
    process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = pem;
    for (const malformed of [
      null,
      {},
      {...signed, assignments: [{principalId: '', role: 'viewer'}]},
      {...signed, assignments: [{principalId: 'a', role: 'superuser'}]},
      {...signed, assignments: [{principalId: 'a', role: 'viewer', nodeRoles: []}]},
      {...signed, extra: true},
    ]) {
      expect(() => plan(equivalent, malformed as never)).toThrow(TreeMigrationEvidenceError);
    }
  });

  it('accepts base64-encoded SPKI public keys and requires a production key even without actor evidence', () => {
    process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = publicKey.export({type: 'spki', format: 'der'}).toString('base64');
    expect(() => plan(equivalent, evidence())).not.toThrow();
    const previousEnvironment = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = '';
    try {
      expect(() => plan()).toThrow(TreeMigrationEvidenceError);
    } finally {
      process.env.NODE_ENV = previousEnvironment;
    }
  });

  it('rejects a valid non-Ed25519 key during production validation without actor evidence', () => {
    const ec = generateKeyPairSync('ec', {namedCurve: 'P-256'}).publicKey;
    const previousEnvironment = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = ec.export({type: 'spki', format: 'pem'}).toString();
    try {
      expect(() => plan()).toThrow(TreeMigrationEvidenceError);
    } finally {
      process.env.NODE_ENV = previousEnvironment;
    }
  });

  it('treats cycles, unknown parents, duplicate bonds, malformed ACLs, and excess graphs as unrepresentable', () => {
    const fixtures: TreeNodeRow[][] = [
      [],
      [row('a', 'b', ACL), row('b', 'a', ACL)],
      [row('root', null, ACL), row('child', 'missing', ACL)],
      [row('root', null, ACL), row('other', null, ACL)],
      [row('root', null, ACL), {...row('child', 'root', ACL), contentDocumentId: 'content-root'}],
      [row('root', null, {...ACL, viewer: ['read', 'unknown'] as never})],
      [row('root', null, {...ACL, viewer: 'read' as never})],
      Array.from({length: 129}, (_, index) => row(`node-${index}`, index === 0 ? null : `node-${index - 1}`, ACL)),
    ];
    for (const rows of fixtures) {
      expect(() => plan(rows)).toThrow(TreeMigrationUnrepresentableError);
    }
    let parent: string | null = null;
    const deep = Array.from({length: 17}, (_, index) => {
      const id = `depth-${index}`;
      const value = row(id, parent, ACL);
      parent = id;
      return value;
    });
    expect(() => plan(deep)).toThrow(TreeMigrationUnrepresentableError);
  });

  it('recomputes a current-exact-to-target diff for owner grant review', () => {
    const result = planExactMigrationDiff({
      rows: equivalent,
      currentManifest: OWNER_ONLY_MIGRATION_TREE_MANIFEST,
      targetManifest: DEFAULT_TREE_MANIFEST,
    });
    expect(result.diff.nodes.find((cell) => cell.principal === 'role:viewer')).toMatchObject({
      old: [], next: ['read'], oldVisible: false, nextVisible: true,
      gained: ['read'], lost: [],
    });
    expect(result.diff.nodes.find((cell) => cell.principal === 'role:owner')?.gained).toEqual([]);
  });
});
