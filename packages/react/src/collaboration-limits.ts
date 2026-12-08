export const COLLABORATION_LIMITS = {
  replacementAggregateBytes: 65_536,
  yjsUpdateBytes: 262_144,
  resultingDocumentBytes: 16 * 1024 * 1024,
} as const;

const UTF8 = new TextEncoder();

export type CollaborationMutationTarget = {
  id: string;
  replacement?: string;
  /** Binary update the editor expects to emit, not a textual/JSON estimate. */
  expectedUpdate?: Uint8Array;
  hidden?: boolean;
  disposed?: boolean;
  /** Accepted for API compatibility only; preflight never reads this estimate. */
  estimatedBytes?: number;
};

export type CollaborationPreflight =
  | {
      ok: true;
      aggregateBytes: number;
      updates: Array<{id: string; bytes: number}>;
    }
  | {
      ok: false;
      code: 'ReplacePayloadTooLarge' | 'YjsUpdateTooLarge';
      aggregateBytes: number;
      targetId?: string;
    };

export function normalizedReplacementBytes(value: string): number {
  return UTF8.encode(value.normalize('NFC')).byteLength;
}

/**
 * Browser early abort only. The server independently measures the actual raw
 * update and replacement strings; this result is never sent as authority.
 */
export function preflightCollaborationMutation(
  targets: readonly CollaborationMutationTarget[],
): CollaborationPreflight {
  let aggregateBytes = 0;
  const updates: Array<{id: string; bytes: number}> = [];
  for (const target of targets) {
    // Hidden/disposed targets must not cause staging, polling, or extra reads.
    if (target.hidden === true || target.disposed === true) continue;
    aggregateBytes += normalizedReplacementBytes(target.replacement ?? '');
    if (aggregateBytes > COLLABORATION_LIMITS.replacementAggregateBytes) {
      return {ok: false, code: 'ReplacePayloadTooLarge', aggregateBytes};
    }
    if (target.expectedUpdate !== undefined) {
      const bytes = target.expectedUpdate.byteLength;
      if (bytes > COLLABORATION_LIMITS.yjsUpdateBytes) {
        return {ok: false, code: 'YjsUpdateTooLarge', aggregateBytes, targetId: target.id};
      }
      updates.push({id: target.id, bytes});
    }
  }
  return {ok: true, aggregateBytes, updates};
}

/**
 * Runs the caller's staging/polling/emission unit only after every active
 * target has passed preflight. No target is touched on a rejected operation.
 */
export function runWithCollaborationPreflight<Result>(
  targets: readonly CollaborationMutationTarget[],
  work: (activeTargets: readonly CollaborationMutationTarget[]) => Result,
): Extract<CollaborationPreflight, {ok: false}> | ({ok: true; result: Result} & Extract<CollaborationPreflight, {ok: true}>) {
  const activeTargets = targets.filter((target) => target.hidden !== true && target.disposed !== true);
  const preflight = preflightCollaborationMutation(activeTargets);
  if (!preflight.ok) return preflight;
  return {...preflight, result: work(activeTargets)};
}
