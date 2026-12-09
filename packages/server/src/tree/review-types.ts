/**
 * Review DTOs for the section-owned tree model.
 *
 * These shapes are what the API and clients exchange; the append-only
 * evidence stays in `tree_section_signoffs` and `tree_review_events`.
 */
import type {LocalizedText} from '../templates/types.js';
import type {TreeSectionReview} from '../templates/tree-manifest.js';
import type {CheckResult} from './section-checks.js';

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
  review: TreeSectionReview;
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
  template: {id: string; version: string; label: LocalizedText} | null;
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
