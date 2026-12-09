import {generateKeyPair, SignJWT} from 'jose';
import {describe, expect, it} from 'vitest';

import {createJwtVerifier} from '../auth-jwt.js';
import type {AccessClaims} from '../auth-types.js';
import {
  hasCanonicalTreeGrant,
  isReservedTreeOwner,
  parseNodeRoleGrants,
  parseTreeGrants,
  toTreeClaims,
  TREE_GRANT_LIMITS,
  type TreeResource,
} from './claims.js';

const TREE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TREE_ID = '22222222-2222-4222-8222-222222222222';
const NODE_ID = 'node-overview';
const DOCUMENT_ID = 'doc-overview';

function grant(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    treeId: TREE_ID,
    bucket: 'acme',
    prefix: 'projects/acme/',
    role: 'viewer',
    ...overrides,
  };
}

function sectionGrant(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return grant({nodeId: NODE_ID, documentId: DOCUMENT_ID, ...overrides});
}

function claimsWith(
  treeGrants: unknown,
  overrides: Partial<AccessClaims> = {},
): AccessClaims {
  return {
    actor: {id: 'user-1', name: 'Ada'},
    bucket: 'content',
    prefix: `.flowdoc-tree/${TREE_ID}/`,
    role: 'owner',
    treeGrants: treeGrants as AccessClaims['treeGrants'],
    ...overrides,
  };
}

function currentResource(
  overrides: Partial<TreeResource> = {},
): TreeResource {
  return {
    treeId: TREE_ID,
    bucket: 'acme',
    key: 'projects/acme/tree.json',
    nodeId: NODE_ID,
    documentId: DOCUMENT_ID,
    ...overrides,
  };
}

function largeNodeRoles(): Record<string, string[]> {
  return Object.fromEntries(
    Array.from({length: 48}, (_, node) => [
      `node-${node}-${'n'.repeat(50)}`,
      Array.from({length: 12}, (_, role) => `role-${role}`),
    ]),
  );
}

describe('parseNodeRoleGrants', () => {
  it('preserves valid named roles without prototype mutation', () => {
    const parsed = parseNodeRoleGrants(
      JSON.parse('{"__proto__":["finance-reviewer"],"node-a":[]}'),
    );

    expect(Object.hasOwn(parsed!, '__proto__')).toBe(true);
    expect(Object.entries(parsed!)).toEqual([
      ['__proto__', ['finance-reviewer']],
      ['node-a', []],
    ]);
  });

  it('supports the 200-code-unit node id boundary', () => {
    const nodeId = 'n'.repeat(TREE_GRANT_LIMITS.nodeIdLength);
    expect(parseNodeRoleGrants({[nodeId]: ['viewer']})).toEqual({
      [nodeId]: ['viewer'],
    });
    expect(() => parseNodeRoleGrants({[`${nodeId}n`]: ['viewer']})).toThrow();
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'node-a'],
    ['a non-array assignment', {'node-a': 'finance-reviewer'}],
    ['a non-string role', {'node-a': [42]}],
    ['an empty node id', {'': ['finance-reviewer']}],
    ['a control character in a node id', {'node\na': ['finance-reviewer']}],
    ['an uppercase role', {'node-a': ['Finance']}],
    ['an underscore role', {'node-a': ['finance_reviewer']}],
    ['a leading digit role', {'node-a': ['1finance']}],
    ['an empty role', {'node-a': ['']}],
    ['an overlong role', {'node-a': ['a'.repeat(65)]}],
    ['reserved owner', {'node-a': ['owner']}],
    ['reserved owner among other roles', {'node-a': ['viewer', 'owner']}],
    ['manage_tree', {'node-a': ['manage_tree']}],
    ['duplicate roles', {'node-a': ['viewer', 'viewer']}],
  ])('rejects %s', (_label, value) => {
    expect(() => parseNodeRoleGrants(value)).toThrow();
  });

  it('rejects more than 64 nodes and 32 roles on one node', () => {
    const nodes = Object.fromEntries(
      Array.from({length: 65}, (_, index) => [`node-${index}`, []]),
    );
    expect(() => parseNodeRoleGrants(nodes)).toThrow();
    expect(() =>
      parseNodeRoleGrants({
        'node-a': Array.from({length: 33}, (_, index) => `role-${index}`),
      }),
    ).toThrow();
  });

  it('rejects role JSON over 16 KiB without truncating it', () => {
    const roles = largeNodeRoles();
    expect(() => parseNodeRoleGrants(roles)).not.toThrow();

    const oversized = Object.fromEntries(
      Array.from({length: 60}, (_, node) => [
        `node-${node}-${'n'.repeat(150)}`,
        Array.from({length: 20}, (_, role) => `role-${role}`),
      ]),
    );
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBeGreaterThan(
      TREE_GRANT_LIMITS.nodeRolesBytes,
    );
    expect(() => parseNodeRoleGrants(oversized)).toThrow();
  });
});

describe('parseTreeGrants', () => {
  it('parses canonical tree-wide and bounded section forms', () => {
    expect(parseTreeGrants(undefined)).toBeUndefined();
    expect(parseTreeGrants([grant({role: 'owner'})])).toEqual([
      {
        treeId: TREE_ID,
        bucket: 'acme',
        prefix: 'projects/acme/',
        role: 'owner',
      },
    ]);
    expect(
      parseTreeGrants([
        sectionGrant({
          role: 'editor',
          nodeRoles: {[NODE_ID]: ['finance-reviewer']},
        }),
      ]),
    ).toEqual([
      {
        treeId: TREE_ID,
        bucket: 'acme',
        prefix: 'projects/acme/',
        role: 'editor',
        nodeId: NODE_ID,
        documentId: DOCUMENT_ID,
        nodeRoles: {[NODE_ID]: ['finance-reviewer']},
      },
    ]);
    expect(parseTreeGrants([grant({nodeId: NODE_ID})])).toHaveLength(1);
    expect(parseTreeGrants([grant({documentId: DOCUMENT_ID})])).toHaveLength(1);
  });

  it('accepts eight distinct sections and rejects a ninth', () => {
    const grants = Array.from({length: 8}, (_, index) =>
      sectionGrant({nodeId: `node-${index}`, documentId: `doc-${index}`}),
    );
    expect(parseTreeGrants(grants)).toHaveLength(8);
    expect(() =>
      parseTreeGrants([
        ...grants,
        sectionGrant({nodeId: 'node-8', documentId: 'doc-8'}),
      ]),
    ).toThrow();
  });

  it.each([
    ['null', null],
    ['an object alias', grant()],
    ['a string', 'treeGrants'],
    ['a null grant', [null]],
    ['an array grant', [[]]],
    ['an unknown grant field', [grant({scope: 'section'})]],
    ['a singular alias', [{treeGrant: grant()}]],
    ['a treeRole alias', [grant({treeRole: 'viewer'})]],
    ['a contentDocumentIds alias', [grant({contentDocumentIds: [DOCUMENT_ID]})]],
    ['missing treeId', [{...grant(), treeId: undefined}]],
    ['missing bucket', [{...grant(), bucket: undefined}]],
    ['missing prefix', [{...grant(), prefix: undefined}]],
    ['missing role', [{...grant(), role: undefined}]],
    ['an inherited required field', [Object.assign(Object.create({role: 'viewer'}), {treeId: TREE_ID, bucket: 'acme', prefix: ''})]],
    ['an invalid tree UUID', [grant({treeId: 'not-a-uuid'})]],
    ['a non-string tree UUID', [grant({treeId: 42})]],
    ['an unknown base role', [grant({role: 'admin'})]],
    ['a scoped reserved owner', [sectionGrant({role: 'owner'})]],
    ['a node-only reserved owner', [grant({role: 'owner', nodeId: NODE_ID})]],
    ['a document-only reserved owner', [grant({role: 'owner', documentId: DOCUMENT_ID})]],
    ['nested reserved owner', [grant({nodeRoles: {node: ['owner']}})]],
    ['duplicate nested roles', [grant({nodeRoles: {node: ['viewer', 'viewer']}})]],
    ['an invalid bucket', [grant({bucket: 'Acme'})]],
    ['a non-folder prefix', [grant({prefix: 'projects/acme'})]],
    ['a traversal prefix', [grant({prefix: 'projects/../'})]],
    ['a control character in a prefix', [grant({prefix: 'projects/\n/'})]],
    ['an empty bound node', [grant({nodeId: ''})]],
    ['an overlong bound node', [grant({nodeId: 'n'.repeat(201)})]],
    ['a control character in a bound node', [grant({nodeId: 'node\n'})]],
    ['a non-string document binding', [grant({documentId: 42})]],
    ['an overlong document binding', [grant({documentId: 'd'.repeat(201)})]],
    ['a foreign bound-node assignment', [sectionGrant({nodeRoles: {other: ['viewer']}})]],
    ['an explicit undefined node role map', [grant({nodeRoles: undefined})]],
  ])('rejects %s', (_label, value) => {
    expect(() => parseTreeGrants(value)).toThrow();
  });

  it('rejects tree-wide and section forms mixed on one tree', () => {
    expect(() => parseTreeGrants([grant({role: 'owner'}), sectionGrant()])).toThrow();
    expect(() => parseTreeGrants([grant(), grant({role: 'owner'})])).toThrow();
  });

  it.each([
    [
      'the same complete binding with another role',
      sectionGrant(),
      sectionGrant({role: 'editor'}),
    ],
    [
      'the same node with another bucket',
      grant({nodeId: NODE_ID}),
      grant({nodeId: NODE_ID, documentId: 'other-doc', bucket: 'other'}),
    ],
    [
      'the same document with another prefix',
      grant({documentId: DOCUMENT_ID}),
      grant({documentId: DOCUMENT_ID, nodeId: 'other-node', prefix: 'archive/'}),
    ],
  ])('rejects %s', (_label, first, second) => {
    expect(() => parseTreeGrants([first, second])).toThrow();
  });

  it('allows independent bindings on another tree', () => {
    expect(
      parseTreeGrants([
        grant({nodeId: NODE_ID}),
        grant({treeId: OTHER_TREE_ID, nodeId: NODE_ID}),
      ]),
    ).toHaveLength(2);
  });

  it('rejects over 64 KiB of canonical grants without truncating entries', () => {
    const grants = Array.from({length: 8}, (_, index) =>
      grant({
        treeId: `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
        nodeRoles: largeNodeRoles(),
      }),
    );
    expect(Buffer.byteLength(JSON.stringify(grants), 'utf8')).toBeGreaterThan(
      TREE_GRANT_LIMITS.grantsBytes,
    );
    expect(() => parseTreeGrants(grants.slice(0, 4))).not.toThrow();
    expect(() => parseTreeGrants(grants)).toThrow();
  });
});

describe('toTreeClaims', () => {
  it('selects only an unbound owner as reserved tree owner', () => {
    const selected = toTreeClaims(
      claimsWith([grant({role: 'owner'})]),
      currentResource({nodeId: undefined, documentId: undefined}),
    );

    expect(selected).toEqual({
      role: 'owner',
      nodeRoles: undefined,
      scope: 'tree-wide',
      binding: {},
    });
    expect(isReservedTreeOwner(selected!)).toBe(true);
    expect(
      isReservedTreeOwner({
        role: 'owner',
        scope: 'section',
        binding: {nodeId: NODE_ID, documentId: DOCUMENT_ID},
      }),
    ).toBe(false);
  });

  it('keeps content ownership independent from a scoped viewer grant', () => {
    const selected = toTreeClaims(
      claimsWith([
        sectionGrant({
          role: 'viewer',
          nodeRoles: {[NODE_ID]: ['finance-reviewer']},
        }),
      ]),
      currentResource(),
    );

    expect(selected).toEqual({
      role: 'viewer',
      nodeRoles: {[NODE_ID]: ['finance-reviewer']},
      scope: 'section',
      binding: {nodeId: NODE_ID, documentId: DOCUMENT_ID},
    });
    expect(isReservedTreeOwner(selected!)).toBe(false);
  });

  it('resolves a document-only binding to the current attachment', () => {
    expect(
      toTreeClaims(
        claimsWith([
          grant({
            documentId: DOCUMENT_ID,
            role: 'editor',
            nodeRoles: {[NODE_ID]: ['finance-reviewer']},
          }),
        ]),
        currentResource(),
      ),
    ).toMatchObject({
      role: 'editor',
      nodeRoles: {[NODE_ID]: ['finance-reviewer']},
      binding: {nodeId: NODE_ID, documentId: DOCUMENT_ID},
    });
  });

  it.each([
    ['another tree', currentResource({treeId: OTHER_TREE_ID})],
    ['another bucket', currentResource({bucket: 'other'})],
    ['a moved prefix', currentResource({key: 'archive/tree.json'})],
    ['a prefix boundary lookalike', currentResource({key: 'projects/acme-other/tree.json'})],
    ['a sibling', currentResource({nodeId: 'node-sibling', documentId: 'doc-sibling'})],
    ['an ancestor', currentResource({nodeId: 'node-parent', documentId: 'doc-parent'})],
    ['a descendant', currentResource({nodeId: 'node-child', documentId: 'doc-child'})],
    ['a detached node', currentResource({documentId: 'doc-other'})],
    ['a tombstoned document', currentResource({nodeId: undefined})],
    ['a missing attachment', currentResource({nodeId: undefined, documentId: undefined})],
  ])('denies an exact section grant for %s', (_label, resource) => {
    expect(toTreeClaims(claimsWith([sectionGrant()]), resource)).toBeNull();
  });

  it('denies when a top-level document narrowing differs from the section', () => {
    expect(
      toTreeClaims(
        claimsWith([sectionGrant()], {documentId: 'doc-other'}),
        currentResource(),
      ),
    ).toBeNull();
    expect(
      toTreeClaims(
        claimsWith([grant({role: 'owner'})], {documentId: 'doc-other'}),
        currentResource(),
      ),
    ).toBeNull();
  });

  it('rejects twin node-only and document-only grants at attachment resolution', () => {
    const grants = [grant({nodeId: NODE_ID}), grant({documentId: DOCUMENT_ID})];
    expect(() => parseTreeGrants(grants)).not.toThrow();
    expect(toTreeClaims(claimsWith(grants), currentResource())).toBeNull();
  });

  it('denies a foreign document-bound node role without owner fallback', () => {
    expect(
      toTreeClaims(
        claimsWith([
          grant({
            documentId: DOCUMENT_ID,
            nodeRoles: {other: ['finance-reviewer']},
          }),
        ]),
        currentResource(),
      ),
    ).toBeNull();
  });

  it('never reads legacy top-level nodeRoles as schema-3 authority', () => {
    expect(
      toTreeClaims(
        claimsWith(undefined, {nodeRoles: {[NODE_ID]: ['finance-reviewer']}}),
        currentResource(),
      ),
    ).toBeNull();
  });

  it('returns no claims for malformed manually supplied grants', () => {
    expect(toTreeClaims(claimsWith([sectionGrant({role: 'owner'})]), currentResource())).toBeNull();
  });

  it('supports one eight-section provider token without tree-scope widening', () => {
    const grants = Array.from({length: 8}, (_, index) =>
      sectionGrant({nodeId: `node-${index}`, documentId: `doc-${index}`}),
    );
    const claims = claimsWith(grants);

    for (let index = 0; index < 8; index += 1) {
      expect(
        toTreeClaims(
          claims,
          currentResource({nodeId: `node-${index}`, documentId: `doc-${index}`}),
        ),
      ).toMatchObject({
        scope: 'section',
        binding: {nodeId: `node-${index}`, documentId: `doc-${index}`},
      });
    }
    expect(
      toTreeClaims(
        claims,
        currentResource({nodeId: 'node-8', documentId: 'doc-8'}),
      ),
    ).toBeNull();
    expect(() => parseTreeGrants([...grants, sectionGrant({nodeId: 'node-8'})])).toThrow();
  });

  it('grants no tree access without explicit treeGrants', () => {
    const claims = {actor: {id: 'u', name: 'U'}, bucket: 'acme', prefix: '', role: 'owner'} as const;
    const resource = {treeId: 't', bucket: 'acme', key: 'k'};
    expect(toTreeClaims(claims as never, resource)).toBeNull();
    // An empty grant list is equally non-authoritative; only explicit grants
    // can select a tree role. The verifier rejects a present wildcard claim
    // below, so a legacy token can never reach this branch.
    expect(toTreeClaims({...claims, treeGrants: []} as never, resource)).toBeNull();
  });
});

describe('canonical tree grant admission', () => {
  const address = {treeId: TREE_ID, bucket: 'acme', key: 'projects/acme/tree.json'};

  it('admits a matching tree-wide grant and rejects a grantless token', () => {
    expect(hasCanonicalTreeGrant(claimsWith([grant()]), address)).toBe(true);
    expect(hasCanonicalTreeGrant(claimsWith(undefined), address)).toBe(false);
    expect(hasCanonicalTreeGrant(claimsWith([]), address)).toBe(false);
  });

  it('admits a section grant without widening it to tree scope', () => {
    const claims = claimsWith([sectionGrant({role: 'editor'})]);
    expect(hasCanonicalTreeGrant(claims, address)).toBe(true);
    expect(
      toTreeClaims(claims, currentResource({nodeId: 'other', documentId: 'other'})),
    ).toBeNull();
  });

  it('fails closed for ambiguous tree-wide grants and other trees', () => {
    expect(
      hasCanonicalTreeGrant(claimsWith([grant(), grant()]), address),
    ).toBe(false);
    expect(
      hasCanonicalTreeGrant(
        claimsWith([grant({treeId: OTHER_TREE_ID})]),
        address,
      ),
    ).toBe(false);
    expect(
      hasCanonicalTreeGrant(
        claimsWith([grant({prefix: 'projects/other/'})]),
        address,
      ),
    ).toBe(false);
  });

  it('rejects a present wildcard claim at verification', async () => {
    const {publicKey, privateKey} = await generateKeyPair('EdDSA', {
      crv: 'Ed25519',
      extractable: true,
    });
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      bucket: 'acme',
      name: 'Ada',
      prefix: '',
      role: 'owner',
      wildcard: true,
    })
      .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
      .setSubject('raw')
      .setIssuer('https://issuer.test')
      .setAudience('flowdoc-test')
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(privateKey);

    const verify = createJwtVerifier({
      audience: 'flowdoc-test',
      issuer: 'https://issuer.test',
      key: publicKey,
    });
    await expect(verify(token)).rejects.toThrow('Invalid or expired');
  });
});
