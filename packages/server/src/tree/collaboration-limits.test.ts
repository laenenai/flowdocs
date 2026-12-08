import {OutgoingMessage} from '@hocuspocus/server';
import {describe, expect, it} from 'vitest';
import * as Y from 'yjs';

import {
  assertReplacementTextsWithinLimit,
  assertReplacementWithinLimit,
  assertResultingDocumentWithinLimit,
  assertYjsUpdateWithinLimit,
  COLLABORATION_LIMITS,
  extractYjsUpdateFromMessage,
  stageAndMeasureIsolatedUpdate,
} from './collaboration-limits.js';

function stateWith(text: string, existing?: Uint8Array): {state: Uint8Array; document: Y.Doc} {
  const document = new Y.Doc();
  if (existing !== undefined) Y.applyUpdate(document, existing);
  document.getText('body').insert(document.getText('body').length, text);
  return {state: Y.encodeStateAsUpdate(document), document};
}

function syncMessage(update: Uint8Array): Uint8Array {
  return new OutgoingMessage('content-document')
    .createSyncMessage()
    .writeUpdate(update)
    .toUint8Array();
}

describe('canonical collaboration byte limits', () => {
  it('pins independent 64 KiB aggregate, 256 KiB wire update, and 16 MiB resulting-state boundaries', () => {
    expect(COLLABORATION_LIMITS).toEqual({
      replacementAggregateBytes: 65_536,
      yjsUpdateBytes: 262_144,
      resultingDocumentBytes: 16_777_216,
    });
    expect(() => assertReplacementWithinLimit(65_536)).not.toThrow();
    expect(() => assertReplacementWithinLimit(65_537)).toThrowError(expect.objectContaining({status: 413, code: 'ReplacePayloadTooLarge'}));
    expect(() => assertYjsUpdateWithinLimit(262_144)).not.toThrow();
    expect(() => assertYjsUpdateWithinLimit(262_145)).toThrowError(expect.objectContaining({status: 413, code: 'YjsUpdateTooLarge'}));
    expect(() => assertResultingDocumentWithinLimit(16_777_216)).not.toThrow();
    expect(() => assertResultingDocumentWithinLimit(16_777_217)).toThrowError(expect.objectContaining({status: 409, code: 'DocumentSizeLimitExceeded'}));
  });

  it('measures normalized UTF-8 aggregate across chunks rather than trusting per-chunk or estimated sizes', () => {
    const chunks = ['e\u0301'.repeat(32_000), 'x'.repeat(1_536)];
    expect(() => assertReplacementTextsWithinLimit(chunks)).not.toThrow();
    expect(() => assertReplacementTextsWithinLimit([...chunks, 'x'])).toThrowError(expect.objectContaining({code: 'ReplacePayloadTooLarge'}));
    expect(() => assertReplacementTextsWithinLimit(['😀'.repeat(16_384)])).not.toThrow();
    expect(() => assertReplacementTextsWithinLimit(['😀'.repeat(16_384), 'x'])).toThrowError(expect.objectContaining({code: 'ReplacePayloadTooLarge'}));
  });

  it('reads actual raw sync bytes before Yjs decoding even at the exact 256 KiB boundary', () => {
    const exact = new Uint8Array(COLLABORATION_LIMITS.yjsUpdateBytes).fill(7);
    const received = syncMessage(exact);
    const extracted = extractYjsUpdateFromMessage(received);
    expect(extracted?.kind).toBe('update');
    expect(extracted?.update).toHaveLength(262_144);
    expect(() => assertYjsUpdateWithinLimit(extracted!.update.byteLength)).not.toThrow();

    expect(() => extractYjsUpdateFromMessage(syncMessage(new Uint8Array(262_145)))).toThrowError(expect.objectContaining({status: 413, code: 'YjsUpdateTooLarge'}));
    const hostileWithLie = new Uint8Array(received);
    Object.defineProperty(hostileWithLie, 'estimatedBytes', {value: 1});
    expect(extractYjsUpdateFromMessage(hostileWithLie)?.update.byteLength).toBe(262_144);
  });

  it('merges onto an isolated candidate using revision encoding and never mutates committed bytes', async () => {
    const committed = stateWith('committed');
    const committedBefore = new Uint8Array(committed.state);
    const stateVector = Y.encodeStateVector(committed.document);
    const edited = new Y.Doc();
    Y.applyUpdate(edited, committed.state);
    edited.getText('body').insert(committed.document.getText('body').length, ' plus isolated');
    const update = Y.encodeStateAsUpdate(edited, stateVector);

    const staged = await stageAndMeasureIsolatedUpdate({committedState: committed.state, update});

    expect(committed.state).toEqual(committedBefore);
    const candidate = new Y.Doc();
    Y.applyUpdate(candidate, staged.candidateState);
    expect(candidate.getText('body').toString()).toBe('committed plus isolated');
    expect(committed.document.getText('body').toString()).toBe('committed');
  });
});
