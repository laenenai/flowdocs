/**
 * Section review client for the tree routes. Every function maps one panel
 * action to the exact server route/body; the server owns all policy (digest
 * freshness, self-approval, blocking checks), so this module never infers an
 * allowed action.
 */

import { apiRequest, requireBody } from './client';
import type { LocalizedText } from './types';

export type TreeSectionReviewState =
  | 'draft'
  | 'submitted'
  | 'accepted'
  | 'returned'
  | 'changed';

export type TreeReviewState = 'draft' | 'in_review' | 'accepted' | 'returned';

export type TreeReviewAction =
  | 'open'
  | 'submit'
  | 'accept'
  | 'return'
  | 'reopen'
  | 'lock'
  | 'unlock';

export type TreeSignoff = {
  seq: number;
  nodeId: string;
  decision: 'accept' | 'return' | 'reopen';
  digest: string;
  workflowId: string;
  workflowVersion: number;
  actorId: string;
  actorName: string;
  reason: string | null;
  createdAt: string;
};

export type TreeReviewEvent = {
  seq: number;
  nodeIds: string[];
  transition:
    | 'submit'
    | 'accept'
    | 'return'
    | 'reopen'
    | 'changed'
    | 'tree_accept'
    | 'tree_return'
    | 'tree_reopen';
  fromState: string | null;
  toState: string | null;
  actorId: string;
  actorName: string;
  reason: string | null;
  createdAt: string;
};

export type CheckStatus = 'pass' | 'fail' | 'unknown';
export type CheckSeverity = 'blocking' | 'advisory';

export type CheckResult = {
  id: string;
  kind: string;
  blockId: string;
  status: CheckStatus;
  message: string;
  severity: CheckSeverity;
  checkVersion: number;
  details?: unknown;
  evaluatedAt: string;
};

export type TreeRequirementBlock = {
  blockId: string;
  blockKey: string;
  label: LocalizedText;
  blockType: string;
  required: boolean;
  present: boolean;
  readonly: boolean;
  locked: boolean;
  canUnlock: boolean;
  digest: string;
  checks: CheckResult[];
};

export type TreeSectionRequirement = {
  nodeId: string;
  label: LocalizedText;
  sectionTypeKey: string;
  review: 'required' | 'optional' | 'none';
  state: TreeSectionReviewState;
  digest: string;
  blocks: TreeRequirementBlock[];
  checks: CheckResult[];
  latestSignoff: TreeSignoff | null;
  allowedActions: TreeReviewAction[];
  requiredMet: boolean;
  blockingChecksPass: boolean;
};

export type TreeRequirements = {
  documentId: string;
  treeVersion: number;
  state: TreeReviewState;
  template: { id: string; version: string; label: LocalizedText } | null;
  sections: TreeSectionRequirement[];
  summary: {
    requiredTotal: number;
    requiredAccepted: number;
    blockingFailures: number;
    submissionMet: boolean;
    acceptanceMet: boolean;
  };
  allowedActions: TreeReviewAction[];
  latestEvent: TreeReviewEvent | null;
};

/** A parsed SSE payload; review refreshes only need the event type. */
export type TreeEvent = {
  type: string;
  [key: string]: unknown;
};

function documentPath(id: string): string {
  return `/api/documents/${encodeURIComponent(id)}`;
}

function sectionPath(id: string, nodeId: string): string {
  return `${documentPath(id)}/tree/sections/${encodeURIComponent(nodeId)}`;
}

function reasonBody(reason: string | undefined): { reason?: string } {
  const trimmed = reason?.trim() ?? '';
  return trimmed === '' ? {} : { reason: trimmed };
}

export async function getTreeRequirements(id: string): Promise<TreeRequirements> {
  const projection = await apiRequest<TreeRequirements>(
    `${documentPath(id)}/tree/requirements`,
  );
  return requireBody(projection);
}

export async function submitTreeSection(
  id: string,
  nodeId: string,
  expectedDigest: string,
): Promise<TreeSectionRequirement> {
  const section = await apiRequest<TreeSectionRequirement>(
    `${sectionPath(id, nodeId)}/submit`,
    {
      method: 'POST',
      body: JSON.stringify({ expectedDigest }),
    },
  );
  return requireBody(section);
}

export async function acceptTreeSection(
  id: string,
  nodeId: string,
  expectedDigest: string,
  reason?: string,
): Promise<TreeSectionRequirement> {
  const section = await apiRequest<TreeSectionRequirement>(
    `${sectionPath(id, nodeId)}/accept`,
    {
      method: 'POST',
      body: JSON.stringify({ expectedDigest, ...reasonBody(reason) }),
    },
  );
  return requireBody(section);
}

export async function returnTreeSection(
  id: string,
  nodeId: string,
  expectedDigest: string,
  reason: string,
): Promise<TreeSectionRequirement> {
  const section = await apiRequest<TreeSectionRequirement>(
    `${sectionPath(id, nodeId)}/return`,
    {
      method: 'POST',
      body: JSON.stringify({ expectedDigest, ...reasonBody(reason) }),
    },
  );
  return requireBody(section);
}

export async function reopenTreeSection(
  id: string,
  nodeId: string,
  reason: string,
): Promise<TreeSectionRequirement> {
  const section = await apiRequest<TreeSectionRequirement>(
    `${sectionPath(id, nodeId)}/reopen`,
    {
      method: 'POST',
      body: JSON.stringify(reasonBody(reason)),
    },
  );
  return requireBody(section);
}

export async function setTreeBlockLock(
  id: string,
  nodeId: string,
  blockId: string,
  locked: boolean,
  reason?: string,
): Promise<TreeSectionRequirement> {
  const section = await apiRequest<TreeSectionRequirement>(
    `${sectionPath(id, nodeId)}/blocks/${encodeURIComponent(blockId)}/lock`,
    {
      method: 'POST',
      body: JSON.stringify({ locked, ...reasonBody(reason) }),
    },
  );
  return requireBody(section);
}

export async function acceptTree(id: string, reason?: string): Promise<TreeRequirements> {
  const projection = await apiRequest<TreeRequirements>(
    `${documentPath(id)}/tree/accept`,
    {
      method: 'POST',
      body: JSON.stringify(reasonBody(reason)),
    },
  );
  return requireBody(projection);
}

export async function returnTree(
  id: string,
  nodeIds: string[],
  reason: string,
): Promise<TreeRequirements> {
  const projection = await apiRequest<TreeRequirements>(
    `${documentPath(id)}/tree/return`,
    {
      method: 'POST',
      body: JSON.stringify({ nodeIds, reason }),
    },
  );
  return requireBody(projection);
}

export async function reopenTree(id: string, reason: string): Promise<TreeRequirements> {
  const projection = await apiRequest<TreeRequirements>(
    `${documentPath(id)}/tree/reopen`,
    {
      method: 'POST',
      body: JSON.stringify({ reason }),
    },
  );
  return requireBody(projection);
}
