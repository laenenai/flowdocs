import {createHash, createPublicKey, verify as verifySignature, type KeyObject} from 'node:crypto';

import {DOCUMENT_ROLES, isDocumentRole, type DocumentRole} from '../auth-types.js';
import {templateManifestHash} from '../templates/validate.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {resolveExactTemplateNodeCapabilities, selectExactNodeAcl} from '../templates/exact-acl.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TreeClaims as CanonicalTreeClaims} from './claims.js';
import {
  expandCapabilities,
  TREE_CAPABILITIES,
  type NodeAcl,
  type TreeCapability,
  type TreeNodeRow,
} from './types.js';
import {resolveNodeCapabilities} from './visibility.js';

export const LEGACY_MIGRATION_EVIDENCE_ISSUER = 'flowdoc-migration-service';
export const LEGACY_MIGRATION_EVIDENCE_AUDIENCE = 'flowdoc-tree-migration';
export const LEGACY_MIGRATION_EVIDENCE_ALGORITHM = 'EdDSA';
export const MIGRATION_EVIDENCE_PUBLIC_KEY_ENV = 'FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY';
export const MAX_LEGACY_MIGRATION_NODES = 128;
export const MAX_LEGACY_MIGRATION_DEPTH = 16;

export type SignedLegacyMigrationEvidence = {
  issuer: string;
  audience: string;
  algorithm: string;
  signature: string;
  /** Unix seconds; the signature covers this canonical envelope. */
  expiresAt: number;
  assignments: readonly {
    principalId: string;
    role: DocumentRole;
    nodeRoles?: Record<string, string[]>;
  }[];
};

export type EffectivePrincipalDiff = {
  nodes: Array<{
    nodeId: string;
    principal: string;
    old: TreeCapability[];
    next: TreeCapability[];
    oldVisible: boolean;
    nextVisible: boolean;
    gained: TreeCapability[];
    lost: TreeCapability[];
  }>;
};

export class TreeMigrationEvidenceError extends Error {
  constructor(message = 'Legacy migration evidence is missing or invalid') {
    super(message);
    this.name = 'TreeMigrationEvidenceError';
  }
}

export class TreeMigrationUnrepresentableError extends Error {
  constructor(message = 'Legacy tree cannot be represented by a standalone migration template') {
    super(message);
    this.name = 'TreeMigrationUnrepresentableError';
  }
}

type Principal = {
  id: string;
  kind: 'base' | 'named' | 'actor';
  role: DocumentRole;
  namedRole?: string;
  nodeRoles?: Record<string, string[]>;
};

const ALL_CAPABILITIES = new Set<TreeCapability>(TREE_CAPABILITIES);
const CAPABILITIES = new Set<string>(TREE_CAPABILITIES);
const EVIDENCE_FIELDS = new Set(['issuer', 'audience', 'algorithm', 'signature', 'expiresAt', 'assignments']);
const ASSIGNMENT_FIELDS = new Set(['principalId', 'role', 'nodeRoles']);
const ROLE_KEY = /^[a-z][a-z0-9-]{0,63}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (record(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function legacyMigrationEvidenceEnvelope(
  evidence: Omit<SignedLegacyMigrationEvidence, 'signature'> & {signature?: string},
): string {
  return canonical({
    issuer: evidence.issuer,
    audience: evidence.audience,
    algorithm: evidence.algorithm,
    expiresAt: evidence.expiresAt,
    assignments: evidence.assignments,
  });
}

function publicKey(raw: string | undefined): KeyObject {
  if (raw === undefined || raw.trim() === '') {
    throw new TreeMigrationEvidenceError(`${MIGRATION_EVIDENCE_PUBLIC_KEY_ENV} is required`);
  }
  const value = raw.trim();
  let key: KeyObject;
  try {
    key = createPublicKey(value);
  } catch {
    try {
      key = createPublicKey({key: Buffer.from(value, 'base64'), format: 'der', type: 'spki'});
    } catch {
      throw new TreeMigrationEvidenceError(`${MIGRATION_EVIDENCE_PUBLIC_KEY_ENV} is invalid`);
    }
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new TreeMigrationEvidenceError(`${MIGRATION_EVIDENCE_PUBLIC_KEY_ENV} must be an Ed25519 public key for EdDSA`);
  }
  return key;
}

function verifyEvidenceEnvelope(value: unknown): SignedLegacyMigrationEvidence {
  if (!record(value) || Object.keys(value).some((key) => !EVIDENCE_FIELDS.has(key))) {
    throw new TreeMigrationEvidenceError();
  }
  const evidence = value as unknown as SignedLegacyMigrationEvidence;
  if (
    evidence.issuer !== LEGACY_MIGRATION_EVIDENCE_ISSUER ||
    evidence.audience !== LEGACY_MIGRATION_EVIDENCE_AUDIENCE ||
    evidence.algorithm !== LEGACY_MIGRATION_EVIDENCE_ALGORITHM ||
    typeof evidence.signature !== 'string' || evidence.signature === '' ||
    !Number.isSafeInteger(evidence.expiresAt) || evidence.expiresAt <= Math.floor(Date.now() / 1000) ||
    !Array.isArray(evidence.assignments)
  ) {
    throw new TreeMigrationEvidenceError();
  }
  const key = publicKey(process.env[MIGRATION_EVIDENCE_PUBLIC_KEY_ENV]);
  let signature: Buffer;
  try {
    if (!/^[A-Za-z0-9_-]+={0,2}$/.test(evidence.signature)) throw new Error('encoding');
    signature = Buffer.from(evidence.signature, 'base64url');
  } catch {
    throw new TreeMigrationEvidenceError();
  }
  let valid = false;
  try {
    valid = key.asymmetricKeyType === 'ed25519' && verifySignature(
      null,
      Buffer.from(legacyMigrationEvidenceEnvelope(evidence)),
      key,
      signature,
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new TreeMigrationEvidenceError();
  return evidence;
}

function validatedAssignments(
  assignments: SignedLegacyMigrationEvidence['assignments'] | undefined,
  rows: readonly TreeNodeRow[],
): SignedLegacyMigrationEvidence['assignments'] {
  if (assignments === undefined) return [];
  if (!Array.isArray(assignments)) throw new TreeMigrationEvidenceError();
  const nodeIds = new Set(rows.map((row) => row.id));
  const principals = new Set<string>();
  for (const assignment of assignments) {
    if (!record(assignment) || Object.keys(assignment).some((key) => !ASSIGNMENT_FIELDS.has(key))) {
      throw new TreeMigrationEvidenceError();
    }
    if (
      typeof assignment.principalId !== 'string' || assignment.principalId.trim() === '' ||
      assignment.principalId.length > 200 || CONTROL.test(assignment.principalId) ||
      principals.has(assignment.principalId) || !isDocumentRole(assignment.role)
    ) {
      throw new TreeMigrationEvidenceError();
    }
    principals.add(assignment.principalId);
    if (assignment.nodeRoles !== undefined) {
      if (!record(assignment.nodeRoles)) throw new TreeMigrationEvidenceError();
      for (const [nodeId, roles] of Object.entries(assignment.nodeRoles)) {
        if (!nodeIds.has(nodeId) || !Array.isArray(roles)) throw new TreeMigrationEvidenceError();
        const unique = new Set<string>();
        for (const role of roles) {
          if (
            typeof role !== 'string' || !ROLE_KEY.test(role) || role === 'owner' || unique.has(role)
          ) {
            throw new TreeMigrationEvidenceError();
          }
          unique.add(role);
        }
      }
    }
  }
  return assignments;
}

function validateAcl(acl: unknown): asserts acl is NodeAcl {
  if (!record(acl)) throw new TreeMigrationUnrepresentableError('Malformed legacy ACL');
  for (const [role, capabilities] of Object.entries(acl)) {
    if (!ROLE_KEY.test(role) || !Array.isArray(capabilities)) {
      throw new TreeMigrationUnrepresentableError('Malformed legacy ACL role');
    }
    const unique = new Set<string>();
    for (const capability of capabilities) {
      if (typeof capability !== 'string' || !CAPABILITIES.has(capability) || unique.has(capability)) {
        throw new TreeMigrationUnrepresentableError('Unknown or duplicate legacy capability');
      }
      unique.add(capability);
    }
    if (role !== 'owner' && unique.has('manage_tree')) {
      throw new TreeMigrationUnrepresentableError('Non-owner legacy structural authority');
    }
  }
}

function validateRows(rows: readonly TreeNodeRow[]): void {
  if (rows.length === 0 || rows.length > MAX_LEGACY_MIGRATION_NODES) {
    throw new TreeMigrationUnrepresentableError('Legacy graph budget exceeded');
  }
  const byId = new Map<string, TreeNodeRow>();
  const content = new Set<string>();
  const roots: TreeNodeRow[] = [];
  const siblingPositions = new Map<string, Set<number>>();
  for (const row of rows) {
    if (
      !record(row) || typeof row.id !== 'string' || row.id === '' || byId.has(row.id) ||
      row.kind !== 'section' || typeof row.label !== 'string' || row.label === '' ||
      !Number.isSafeInteger(row.position) || row.position < 0 ||
      (row.contentDocumentId !== null && (typeof row.contentDocumentId !== 'string' || row.contentDocumentId === ''))
    ) {
      throw new TreeMigrationUnrepresentableError('Malformed legacy node');
    }
    byId.set(row.id, row);
    validateAcl(row.acl);
    if (row.contentDocumentId !== null) {
      if (content.has(row.contentDocumentId)) {
        throw new TreeMigrationUnrepresentableError('Duplicate legacy content bond');
      }
      content.add(row.contentDocumentId);
    }
    if (row.parentId === null) roots.push(row);
    const key = row.parentId ?? '<root>';
    const positions = siblingPositions.get(key) ?? new Set<number>();
    if (positions.has(row.position)) {
      throw new TreeMigrationUnrepresentableError('Ambiguous legacy sibling order');
    }
    positions.add(row.position);
    siblingPositions.set(key, positions);
  }
  if (roots.length !== 1) throw new TreeMigrationUnrepresentableError('Legacy graph must have one root');
  for (const row of rows) {
    let current: TreeNodeRow | undefined = row;
    const seen = new Set<string>();
    let depth = 0;
    while (current !== undefined) {
      if (seen.has(current.id)) throw new TreeMigrationUnrepresentableError('Legacy graph cycle');
      seen.add(current.id);
      depth += 1;
      if (depth > MAX_LEGACY_MIGRATION_DEPTH) {
        throw new TreeMigrationUnrepresentableError('Legacy graph depth exceeded');
      }
      if (current.parentId === null) break;
      current = byId.get(current.parentId);
      if (current === undefined) throw new TreeMigrationUnrepresentableError('Unknown legacy parent');
    }
  }
}

function compatibleManifest(manifest: TreeTemplateManifest): void {
  const mapping = manifest.legacyMigration;
  if (
    mapping === undefined || mapping.rootPlacement !== manifest.tree.root.key ||
    mapping.sectionType !== manifest.tree.root.type ||
    manifest.tree.root.type !== 'document' ||
    manifest.sectionTypes[mapping.sectionType]?.content.kind !== 'document'
  ) {
    throw new TreeMigrationUnrepresentableError('Template has no compatible legacy migration mapping');
  }
}

function selectedRows(rows: readonly TreeNodeRow[], manifest: TreeTemplateManifest): TreeNodeRow[] {
  compatibleManifest(manifest);
  return [...rows].sort((left, right) => left.id.localeCompare(right.id)).map((row) => ({
    ...row,
    placementKey: row.parentId === null ? manifest.legacyMigration!.rootPlacement : null,
    sectionTypeKey: manifest.legacyMigration!.sectionType,
    acl: selectExactNodeAcl(manifest, {
      placementKey: row.parentId === null ? manifest.legacyMigration!.rootPlacement : null,
      sectionTypeKey: manifest.legacyMigration!.sectionType,
    }),
  }));
}

function namedLegacy(
  node: TreeNodeRow,
  role: string,
  parent: ReadonlySet<TreeCapability>,
): Set<TreeCapability> {
  const granted = expandCapabilities(node.acl[role] ?? []);
  return new Set(TREE_CAPABILITIES.filter((capability) => granted.has(capability) && parent.has(capability)));
}

function namedExact(
  node: TreeNodeRow,
  role: string,
  parent: ReadonlySet<TreeCapability>,
): Set<TreeCapability> {
  const granted = new Set<TreeCapability>(
    role === 'owner' ? [] : (node.acl[role] ?? []).filter((capability) => capability !== 'manage_tree'),
  );
  return new Set(TREE_CAPABILITIES.filter((capability) => granted.has(capability) && parent.has(capability)));
}

function capabilities(
  rows: readonly TreeNodeRow[],
  principal: Principal,
  mode: 'legacy' | 'exact',
): Map<string, Set<TreeCapability>> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const root = rows.find((row) => row.parentId === null)!;
  const result = new Map<string, Set<TreeCapability>>();
  const claims: CanonicalTreeClaims = {
    role: principal.role,
    scope: 'tree-wide',
    binding: {},
    ...(principal.nodeRoles === undefined ? {} : {nodeRoles: principal.nodeRoles}),
  };
  const visit = (row: TreeNodeRow, parent: ReadonlySet<TreeCapability>): void => {
    let current: Set<TreeCapability>;
    if (principal.kind === 'named') {
      current = mode === 'legacy'
        ? namedLegacy(row, principal.namedRole!, parent)
        : namedExact(row, principal.namedRole!, parent);
    } else {
      current = mode === 'legacy'
        ? resolveNodeCapabilities({claims, nodeId: row.id, nodeAcl: row.acl, parentCapabilities: parent})
        : resolveExactTemplateNodeCapabilities({claims, nodeId: row.id, nodeAcl: row.acl, parentCapabilities: parent});
    }
    result.set(row.id, current);
    for (const child of rows.filter((candidate) => candidate.parentId === row.id)) {
      visit(child, result.get(row.id)!);
    }
  };
  visit(root, ALL_CAPABILITIES);
  if (result.size !== byId.size) throw new TreeMigrationUnrepresentableError('Disconnected legacy graph');
  return result;
}

function principals(
  rows: readonly TreeNodeRow[],
  current: TreeTemplateManifest | undefined,
  target: TreeTemplateManifest,
  assignments: SignedLegacyMigrationEvidence['assignments'],
): Principal[] {
  const result: Principal[] = DOCUMENT_ROLES.map((role) => ({id: `role:${role}`, kind: 'base', role}));
  const named = new Set<string>();
  for (const acl of [current?.acl, target.acl, ...rows.map((row) => row.acl)]) {
    for (const role of Object.keys(acl ?? {})) {
      if (!(DOCUMENT_ROLES as readonly string[]).includes(role)) named.add(role);
    }
  }
  for (const role of [...named].sort()) {
    result.push({id: `role:${role}`, kind: 'named', role: 'viewer', namedRole: role});
  }
  for (const assignment of assignments) {
    result.push({
      id: `actor:${assignment.principalId}`,
      kind: 'actor',
      role: assignment.role,
      ...(assignment.nodeRoles === undefined ? {} : {nodeRoles: assignment.nodeRoles}),
    });
  }
  return result.sort((left, right) => left.id.localeCompare(right.id));
}

function diff(input: {
  rows: readonly TreeNodeRow[];
  currentManifest?: TreeTemplateManifest;
  targetManifest: TreeTemplateManifest;
  assignments: SignedLegacyMigrationEvidence['assignments'];
}): EffectivePrincipalDiff {
  validateRows(input.rows);
  const oldRows = input.currentManifest === undefined ? input.rows : selectedRows(input.rows, input.currentManifest);
  const nextRows = selectedRows(input.rows, input.targetManifest);
  const cells: EffectivePrincipalDiff['nodes'] = [];
  for (const principal of principals(input.rows, input.currentManifest, input.targetManifest, input.assignments)) {
    const oldMap = capabilities(oldRows, principal, input.currentManifest === undefined ? 'legacy' : 'exact');
    const nextMap = capabilities(nextRows, principal, 'exact');
    for (const row of [...input.rows].sort((left, right) => left.id.localeCompare(right.id))) {
      const old = [...oldMap.get(row.id)!].sort();
      const next = [...nextMap.get(row.id)!].sort();
      cells.push({
        nodeId: row.id,
        principal: principal.id,
        old,
        next,
        oldVisible: old.includes('read'),
        nextVisible: next.includes('read'),
        gained: next.filter((capability) => !old.includes(capability)),
        lost: old.filter((capability) => !next.includes(capability)),
      });
    }
  }
  return {nodes: cells};
}

function result(rows: readonly TreeNodeRow[], target: TreeTemplateManifest, changes: EffectivePrincipalDiff) {
  const pin: TreeTemplatePin = {
    id: target.id,
    version: target.version,
    manifestHash: templateManifestHash(target),
  };
  const diffHash = createHash('sha256').update(canonical({
    target: pin,
    nodes: [...rows].sort((left, right) => left.id.localeCompare(right.id)).map((row) => ({
      id: row.id,
      parentId: row.parentId,
      position: row.position,
      contentDocumentId: row.contentDocumentId,
    })),
    diff: changes,
  })).digest('hex');
  return {target: pin, diff: changes, diffHash};
}

export function planLegacyMigration(input: {
  rows: readonly TreeNodeRow[];
  defaultManifest: TreeTemplateManifest;
  ownerOnlyManifest: TreeTemplateManifest;
  externalEvidence?: SignedLegacyMigrationEvidence;
}): {target: TreeTemplatePin; diff: EffectivePrincipalDiff; diffHash: string} {
  if (process.env.NODE_ENV === 'production' || input.externalEvidence !== undefined) {
    publicKey(process.env[MIGRATION_EVIDENCE_PUBLIC_KEY_ENV]);
  }
  const evidence = input.externalEvidence === undefined ? undefined : verifyEvidenceEnvelope(input.externalEvidence);
  validateRows(input.rows);
  const assignments = validatedAssignments(evidence?.assignments, input.rows);
  const defaultDiff = diff({rows: input.rows, targetManifest: input.defaultManifest, assignments});
  if (defaultDiff.nodes.every((cell) => cell.gained.length === 0 && cell.lost.length === 0 && cell.oldVisible === cell.nextVisible)) {
    return result(input.rows, input.defaultManifest, defaultDiff);
  }
  const ownerDiff = diff({rows: input.rows, targetManifest: input.ownerOnlyManifest, assignments});
  if (ownerDiff.nodes.some((cell) => cell.gained.length > 0)) {
    throw new TreeMigrationUnrepresentableError('Owner-only migration would widen access');
  }
  return result(input.rows, input.ownerOnlyManifest, ownerDiff);
}

export function planExactMigrationDiff(input: {
  rows: readonly TreeNodeRow[];
  currentManifest: TreeTemplateManifest;
  targetManifest: TreeTemplateManifest;
  externalEvidence?: SignedLegacyMigrationEvidence;
  /** Previously verified durable assignments; transport signature/expiry is not re-evaluated. */
  verifiedAssignments?: SignedLegacyMigrationEvidence['assignments'];
}): {target: TreeTemplatePin; diff: EffectivePrincipalDiff; diffHash: string} {
  if (input.externalEvidence !== undefined && input.verifiedAssignments !== undefined) {
    throw new TreeMigrationEvidenceError('Choose either fresh signed evidence or durable verified assignments');
  }
  if (process.env.NODE_ENV === 'production' || input.externalEvidence !== undefined) {
    publicKey(process.env[MIGRATION_EVIDENCE_PUBLIC_KEY_ENV]);
  }
  const evidence = input.externalEvidence === undefined ? undefined : verifyEvidenceEnvelope(input.externalEvidence);
  validateRows(input.rows);
  const assignments = validatedAssignments(
    input.verifiedAssignments ?? evidence?.assignments,
    input.rows,
  );
  return result(input.rows, input.targetManifest, diff({
    rows: input.rows,
    currentManifest: input.currentManifest,
    targetManifest: input.targetManifest,
    assignments,
  }));
}
