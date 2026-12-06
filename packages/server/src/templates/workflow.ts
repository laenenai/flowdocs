/**
 * Built-in workflow definitions.
 *
 * V1 ships exactly one workflow. The definition reproduces the transitions that
 * the existing submit → review → accept/return/reopen routes perform today, but
 * expresses them as data so a later slice can add a generic transition service
 * or a richer state machine without rewriting route code.
 */
import type {WorkflowDefinition} from './types.js';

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
