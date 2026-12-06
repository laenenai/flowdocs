import type {onChangePayload} from '@hocuspocus/server';
import * as Y from 'yjs';

import {getDevUser, type Actor} from './auth.js';
import type {StoreRevisionInput, StoredRevision} from './document-persistence.js';
import {getLatestVersionState, insertVersion} from './history-db.js';
import {getInstanceState} from './instance.js';
import {metrics} from './metrics.js';
import {blocksFromYState} from './markdown.js';

const FLUSH_DELAY_MS = 1500;
const MAX_WINDOW_MS = 5000;

export type HistoryRecorderDeps = {
  /**
   * The transactional revision store (Task 5): it persists a state under
   * the document lock, merges a concurrent remote edit, and appends the
   * deduped version row.
   */
  storeRevision: (input: StoreRevisionInput) => Promise<StoredRevision>;
};

type PendingVersion = {
  /**
   * Snapshot captured at change time. Hocuspocus unloads a document as soon
   * as its last connection closes, so a timer cannot read the live document
   * later. Encoding per change is acceptable for MVP-sized documents and can
   * be replaced with update replay + a base snapshot if needed.
   */
  state: Uint8Array;
  actors: Map<string, Actor>;
  firstAt: number;
  lastActor: Actor;
  timer: ReturnType<typeof setTimeout>;
};

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * Compares two Yjs snapshots at the top-level block level. It is deliberately
 * cheap and human-readable rather than a character-level diff.
 */
export function summarizeStates(
  previous: Uint8Array,
  next: Uint8Array,
): string {
  try {
    const before = new Map(
      blocksFromYState(previous).map((block) => [block.id, block]),
    );
    const after = new Map(
      blocksFromYState(next).map((block) => [block.id, block]),
    );

    let added = 0;
    let removed = 0;
    let edited = 0;
    let typeChanged = 0;

    for (const [id, block] of after) {
      const old = before.get(id);
      if (!old) {
        added++;
      } else if (old.type !== block.type) {
        typeChanged++;
      } else if (old.text !== block.text) {
        edited++;
      }
    }
    for (const id of before.keys()) {
      if (!after.has(id)) {
        removed++;
      }
    }

    const parts: string[] = [];
    if (added > 0) {
      parts.push(`added ${plural(added, 'block')}`);
    }
    if (removed > 0) {
      parts.push(`deleted ${plural(removed, 'block')}`);
    }
    if (edited > 0) {
      parts.push(`edited ${plural(edited, 'block')}`);
    }
    if (typeChanged > 0) {
      parts.push(`changed ${plural(typeChanged, 'block')} type`);
    }
    return parts.length > 0 ? parts.join(', ') : 'updated formatting or comments';
  } catch {
    return 'edited the document';
  }
}

function actorFromPayload(payload: onChangePayload): Actor {
  const connectionContext = (
    payload.connection as {context?: {user?: Actor; skipHistory?: boolean}} | undefined
  )?.context;
  const directContext = payload.context as
    | {user?: Actor; skipHistory?: boolean}
    | undefined;
  return connectionContext?.user ?? directContext?.user ?? getDevUser();
}

function shouldSkip(payload: onChangePayload): boolean {
  const connectionContext = (
    payload.connection as {context?: {skipHistory?: boolean}} | undefined
  )?.context;
  const directContext = payload.context as
    | {skipHistory?: boolean}
    | undefined;
  return (
    connectionContext?.skipHistory === true ||
    directContext?.skipHistory === true
  );
}

/**
 * Redis replayed a remote instance's update onto this instance's
 * in-memory document. The originating instance records the history entry;
 * recording it again here would duplicate the row.
 */
function isRedisOrigin(payload: onChangePayload): boolean {
  const origin = payload.transactionOrigin as {source?: unknown} | null | undefined;
  return (
    typeof origin === 'object' && origin !== null && origin.source === 'redis'
  );
}

/**
 * Coalesces rapid Yjs updates into readable versions. A burst of typing
 * becomes one history entry after 1.5s of quiet, capped at 5s. Each
 * entry is recorded against the post-merge persisted state the revision
 * store returns, never against a stale local snapshot.
 */
export class HistoryRecorder {
  private pending = new Map<string, PendingVersion>();
  private inFlight = new Set<Promise<void>>();

  constructor(private readonly deps: HistoryRecorderDeps) {}

  /** Exposes the pending-entry count so tests can observe coalescing. */
  pendingCountForTests(): number {
    return this.pending.size;
  }

  async recordCreated(
    documentId: string,
    state: Uint8Array,
    actor: Actor,
  ): Promise<void> {
    await insertVersion(
      documentId,
      actor,
      [actor],
      'Document created',
      state,
    );
  }

  async recordSnapshot(
    documentId: string,
    state: Uint8Array,
    actor: Actor,
    summary: string,
  ): Promise<void> {
    await insertVersion(documentId, actor, [actor], summary, state);
  }

  record(payload: onChangePayload): void {
    if (
      shouldSkip(payload) ||
      payload.document.isDestroyed ||
      isRedisOrigin(payload)
    ) {
      return;
    }

    const actor = actorFromPayload(payload);
    const now = Date.now();
    const state = Y.encodeStateAsUpdate(payload.document);
    const existing = this.pending.get(payload.documentName);

    if (!existing) {
      const timer = setTimeout(() => {
        void this.flush(payload.documentName);
      }, FLUSH_DELAY_MS);
      const pending: PendingVersion = {
        actors: new Map([[actor.id, actor]]),
        firstAt: now,
        lastActor: actor,
        state,
        timer,
      };
      this.pending.set(payload.documentName, pending);
      return;
    }

    existing.state = state;
    existing.actors.set(actor.id, actor);
    existing.lastActor = actor;

    if (now - existing.firstAt >= MAX_WINDOW_MS) {
      clearTimeout(existing.timer);
      void this.flush(payload.documentName);
      return;
    }

    clearTimeout(existing.timer);
    existing.timer = setTimeout(() => {
      void this.flush(payload.documentName);
    }, FLUSH_DELAY_MS);
  }

  async flush(documentName: string): Promise<void> {
    const pending = this.pending.get(documentName);
    if (!pending) {
      return;
    }
    this.pending.delete(documentName);
    clearTimeout(pending.timer);

    // The flush observation covers the whole coalesced write (persist,
    // summarize, record), on the task actually awaited below.
    const observeFlush = metrics.historyFlushSeconds.startTimer();
    const task = this.writeVersion(documentName, pending).finally(
      () => observeFlush(),
    );
    this.inFlight.add(task);
    try {
      await task;
    } finally {
      this.inFlight.delete(task);
    }
  }

  private async writeVersion(
    documentName: string,
    pending: PendingVersion,
  ): Promise<void> {
    try {
      // 1. Persist the coalesced local snapshot. Another instance may have
      //    stored a concurrent edit while this one buffered the change;
      //    the store merges it in under the document lock and returns the
      //    state the row now holds.
      const revision = await this.deps.storeRevision({
        documentId: documentName,
        state: pending.state,
        instanceId: getInstanceState().id,
      });

      // 2. Summarize against the last recorded version using the merged
      //    persisted state, so the entry describes what readers see.
      const previous = await getLatestVersionState(documentName);
      const summary =
        previous === null
          ? 'History started'
          : summarizeStates(previous, revision.state);

      // 3. Record the version through the store: the merged state is the
      //    stored state now, so the store resolves it as equal and its
      //    history append writes exactly one deduped row behind the same
      //    document lock. A deleted document stays a no-op — `changed` is
      //    not consulted because a true result can also mean exactly
      //    that.
      await this.deps.storeRevision({
        documentId: documentName,
        state: revision.state,
        instanceId: getInstanceState().id,
        history: {
          actor: pending.lastActor,
          actors: [...pending.actors.values()],
          summary,
        },
      });
    } catch (error) {
      // The document can be deleted between the pending update and the
      // store. That is a normal race, not a history failure.
      if ((error as {code?: string}).code === '23503') {
        return;
      }
      console.error(`Could not record history for ${documentName}`, error);
    }
  }

  async flushAll(): Promise<void> {
    for (const name of [...this.pending.keys()]) {
      void this.flush(name);
    }
    await Promise.all([...this.inFlight]);
  }
}
