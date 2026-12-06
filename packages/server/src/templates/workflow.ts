/**
 * Built-in workflow definitions.
 *
 * V1 ships exactly one workflow. The definition reproduces the transitions that
 * the existing submit → review → accept/return/reopen routes perform today, but
 * expresses them as data so a later slice can add a generic transition service
 * or a richer state machine without rewriting route code.
 */
import {HttpError} from '../types.js';
import type {
  DocumentStatus,
  WorkflowAction,
  WorkflowDefinition,
} from './types.js';

export const SINGLE_REVIEW_WORKFLOW: WorkflowDefinition = {
  id: 'flowdoc/single-review',
  version: 1,
  transitions: [
    {
      id: 'submit',
      action: 'submit',
      from: ['draft', 'ready', 'returned', 'reopened'],
      to: 'submitted',
    },
    {
      id: 'accept',
      action: 'accept',
      from: ['submitted'],
      to: 'accepted',
    },
    {
      id: 'return',
      action: 'return',
      from: ['submitted'],
      to: 'returned',
    },
    {
      id: 'reopen',
      action: 'reopen',
      from: ['accepted', 'reopened'],
      to: 'reopened',
    },
  ],
};

/**
 * Resolve a pinned `{id, version}` reference, or `null` when this server does
 * not know that exact definition. Never falls back to the built-in: an unknown
 * workflow fails closed at publish and at request time.
 */
export function resolveWorkflow(
  id: string,
  version: number,
): WorkflowDefinition | null {
  if (
    id === SINGLE_REVIEW_WORKFLOW.id &&
    version === SINGLE_REVIEW_WORKFLOW.version
  ) {
    return SINGLE_REVIEW_WORKFLOW;
  }
  return null;
}

/**
 * Resolve the workflow a document is pinned to. A null/absent pin is a legacy
 * schema-1 row and runs the built-in. A stamp this server does not know fails
 * closed with `409 UnsupportedDefinition`; it never silently falls back.
 */
export function workflowForDocument(
  document: {
    workflow_id: string | null | undefined;
    workflow_version: number | null | undefined;
  },
  documentId: string,
): WorkflowDefinition {
  const workflowId = document.workflow_id;
  const workflowVersion = document.workflow_version;
  if (workflowId === null || workflowId === undefined) {
    return SINGLE_REVIEW_WORKFLOW;
  }
  const version = Number(workflowVersion);
  if (
    workflowVersion === null ||
    workflowVersion === undefined ||
    !Number.isInteger(version)
  ) {
    throw new HttpError(
      409,
      `Document ${documentId} pins workflow ${workflowId} without a valid version`,
      'UnsupportedDefinition',
      {workflowId, workflowVersion: workflowVersion ?? null},
    );
  }
  const workflow = resolveWorkflow(workflowId, version);
  if (workflow === null) {
    throw new HttpError(
      409,
      `Workflow ${workflowId}@${version} is not supported by this server`,
      'UnsupportedDefinition',
      {workflowId, workflowVersion: version},
    );
  }
  return workflow;
}

export type Transition = {
  id: string;
  from: DocumentStatus;
  to: DocumentStatus;
};

/**
 * Look up the transition an action would take from the current state.
 *
 * This is the generic seam behind the lifecycle routes: the built-in
 * definition reproduces every existing transition, and a future definition can
 * add states without route changes. The refusal codes stay compatible with the
 * hand-written checks they replace:
 *
 * - `accept`/`return` outside `submitted` keep `NotSubmitted`, because the
 *   document is simply not in review;
 * - every other mismatch is `InvalidTransition`.
 */
export function assertTransition({
  workflow,
  action,
  status,
}: {
  workflow: WorkflowDefinition;
  action: WorkflowAction;
  status: DocumentStatus;
}): Transition {
  const transition = workflow.transitions.find(
    (candidate) =>
      candidate.action === action && candidate.from.includes(status),
  );
  if (transition !== undefined) {
    return {id: transition.id, from: status, to: transition.to};
  }

  const actionExists = workflow.transitions.some(
    (candidate) => candidate.action === action,
  );
  if (actionExists && (action === 'accept' || action === 'return')) {
    throw new HttpError(
      409,
      'The document is not submitted for review',
      'NotSubmitted',
    );
  }
  throw new HttpError(
    409,
    `Cannot ${action} a document in status ${status}`,
    'InvalidTransition',
  );
}
