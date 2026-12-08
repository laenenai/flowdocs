import {IncomingMessage} from '@hocuspocus/server';
import * as Y from 'yjs';

import {HttpError} from '../types.js';

export const COLLABORATION_LIMITS = {
  replacementAggregateBytes: 65_536,
  yjsUpdateBytes: 262_144,
  resultingDocumentBytes: 16 * 1024 * 1024,
} as const;

const UTF8 = new TextEncoder();

function boundedError(status: number, message: string, code: string): HttpError {
  return new HttpError(status, message, code);
}

export function assertYjsUpdateWithinLimit(actualBytes: number): void {
  if (!Number.isSafeInteger(actualBytes) || actualBytes < 0) {
    throw boundedError(400, 'Invalid Yjs update byte length', 'YjsUpdateInvalid');
  }
  if (actualBytes > COLLABORATION_LIMITS.yjsUpdateBytes) {
    throw boundedError(413, 'Yjs update exceeds 256 KiB', 'YjsUpdateTooLarge');
  }
}

export function assertReplacementWithinLimit(normalizedAggregateBytes: number): void {
  if (!Number.isSafeInteger(normalizedAggregateBytes) || normalizedAggregateBytes < 0) {
    throw boundedError(400, 'Invalid replacement byte length', 'ReplacePayloadInvalid');
  }
  if (normalizedAggregateBytes > COLLABORATION_LIMITS.replacementAggregateBytes) {
    throw boundedError(413, 'Replacement payload exceeds 64 KiB', 'ReplacePayloadTooLarge');
  }
}

export function assertResultingDocumentWithinLimit(actualBytes: number): void {
  if (!Number.isSafeInteger(actualBytes) || actualBytes < 0) {
    throw boundedError(400, 'Invalid document byte length', 'DocumentSizeInvalid');
  }
  if (actualBytes > COLLABORATION_LIMITS.resultingDocumentBytes) {
    throw boundedError(409, 'Resulting document exceeds 16 MiB', 'DocumentSizeLimitExceeded');
  }
}

export function normalizedReplacementBytes(value: string): number {
  return UTF8.encode(value.normalize('NFC')).byteLength;
}

/** Server-side aggregate measurement. Client estimates are deliberately absent. */
export function assertReplacementTextsWithinLimit(values: Iterable<string>): void {
  let aggregate = 0;
  for (const value of values) {
    aggregate += normalizedReplacementBytes(value);
    // Stop before an attacker can make the numeric aggregate or any later work
    // unbounded. Every earlier value was measured, never an estimatedBytes hint.
    assertReplacementWithinLimit(aggregate);
  }
}

export type ReceivedYjsPayload =
  | {kind: 'update' | 'sync-step-2' | 'state-vector'; update: Uint8Array};

/**
 * Extracts the length-delimited Yjs payload from a Hocuspocus sync frame.
 * This parses only the transport envelope: it performs no Yjs decoding and it
 * ignores every out-of-band estimate a caller might attach to the object.
 */
export function extractYjsUpdateFromMessage(
  rawMessage: Uint8Array,
  enforceUpdateLimit = true,
): ReceivedYjsPayload | null {
  const message = new IncomingMessage(rawMessage);
  message.readVarString();
  const messageType = message.readVarUint();
  // MessageType.Sync = 0 and MessageType.SyncReply = 4 share the sync body.
  if (messageType !== 0 && messageType !== 4) return null;
  const syncType = message.readVarUint();
  if (syncType !== 0 && syncType !== 1 && syncType !== 2) return null;
  const update = message.readVarUint8Array();
  if (enforceUpdateLimit) assertYjsUpdateWithinLimit(update.byteLength);
  return {
    kind: syncType === 0 ? 'state-vector' : syncType === 1 ? 'sync-step-2' : 'update',
    update,
  };
}

/**
 * Applies an admitted delta to an isolated Y.Doc and measures exactly the
 * encoding used by document revision persistence. The committed Uint8Array is
 * only read; no update event or mutation can reach its originating document.
 */
export async function stageAndMeasureIsolatedUpdate(input: {
  committedState: Uint8Array;
  update: Uint8Array;
  /** Internal peer SyncStep2 may carry a whole legal document. */
  enforceUpdateLimit?: boolean;
}): Promise<{candidateState: Uint8Array}> {
  if (input.enforceUpdateLimit !== false) assertYjsUpdateWithinLimit(input.update.byteLength);
  const candidate = new Y.Doc();
  try {
    Y.applyUpdate(candidate, input.committedState);
    Y.applyUpdate(candidate, input.update);
    const candidateState = Y.encodeStateAsUpdate(candidate);
    assertResultingDocumentWithinLimit(candidateState.byteLength);
    return {candidateState};
  } finally {
    candidate.destroy();
  }
}
