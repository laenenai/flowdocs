import {HttpError} from '../types.js';
import {operationalError} from '../observability.js';

const CONNECTION_LIFETIME_MS = 15 * 60 * 1_000;
const DEFAULT_RECONCILIATION_MS = 30_000;

function admissionKey(connectionId: string, documentId: string): string {
  return `${connectionId}\u0000${documentId}`;
}

export type TreeRoomInvalidator = {
  trackAdmission(input: {
    treeId: string;
    documentId: string;
    connectionId: string;
    expiresAt: number;
    eventSeq: number;
  }): void;
  assertUpdateAllowed(connectionId: string, documentId: string, now?: number): void;
  /**
   * True while any admission belonging to this connection id is still open and
   * unexpired. The admission currently expiring has already been marked closed,
   * so it does not count itself.
   */
  hasOpenAdmission(connectionId: string): boolean;
  /**
   * Store authorization is server-side durability, not a client write: it
   * must not require a live admission (the last client has usually already
   * disconnected) or an unexpired token. It still refuses a paused or stale
   * tree generation so an obsolete room cannot overwrite newer content.
   */
  assertStoreAllowed(treeId: string, eventSeq: number): void;
  invalidateTree(treeId: string, eventSeq: number): Promise<void>;
  reconcileNow(): Promise<void>;
  close(): void;
  /**
   * Removes this connection/document admission during ordinary disconnect.
   * With no document id it removes every admission belonging to the socket.
   */
  releaseConnection(connectionId: string, documentId?: string): void;
  /** A lost wake-up channel is uncertainty, not permission to keep writing. */
  setBusHealthy(healthy: boolean): void;
  /** Raw-upgrade admission remains paused until reconciliation succeeds. */
  admissionAllowed(): boolean;
};

export function createTreeRoomInvalidator(deps: {
  closeConnections(documentId: string): void;
  /** Production closes exactly one socket document; tests may use the room fallback. */
  closeConnection?(connectionId: string, documentId: string): void;
  listTreeContentDocumentIds(treeId: string): Promise<string[]>;
  loadTreeEventHead(treeId: string): Promise<number>;
  now(): number;
  reconciliationMs?: number;
}): TreeRoomInvalidator {
  type Admission = {
    treeId: string;
    documentId: string;
    connectionId: string;
    eventSeq: number;
    deadline: number;
    open: boolean;
    timer: ReturnType<typeof setTimeout>;
  };
  const admissions = new Map<string, Admission>();
  const knownTrees = new Set<string>();
  const knownRooms = new Map<string, Set<string>>();
  const durableHeads = new Map<string, number>();
  let paused = false;
  let closed = false;
  let reconciling: Promise<void> | null = null;

  function closeDocumentOnce(documentIds: Iterable<string>): void {
    for (const documentId of new Set(documentIds)) {
      deps.closeConnections(documentId);
    }
  }

  function closeAdmissionConnection(connectionId: string, documentId: string): void {
    if (deps.closeConnection !== undefined) deps.closeConnection(connectionId, documentId);
  }

  function generationError(): HttpError {
    return new HttpError(409, 'The tree generation changed; reconnect required', 'TreeGenerationChanged');
  }

  function pausedError(): HttpError {
    return new HttpError(503, 'Tree room admission is paused; reconciliation is required', 'TreeRoomReconciliationRequired');
  }

  function fenceAdmissions(treeId?: string): void {
    for (const admission of admissions.values()) {
      if (treeId !== undefined && admission.treeId !== treeId) continue;
      admission.open = false;
      clearTimeout(admission.timer);
    }
  }

  function closeKnownTreeRooms(treeId?: string): void {
    const rooms = new Set<string>();
    for (const [knownTreeId, documentIds] of knownRooms) {
      if (treeId === undefined || knownTreeId === treeId) {
        for (const id of documentIds) rooms.add(id);
      }
    }
    for (const admission of admissions.values()) {
      if (treeId === undefined || admission.treeId === treeId) rooms.add(admission.documentId);
    }
    closeDocumentOnce(rooms);
  }

  function pause(treeId?: string): void {
    paused = true;
    fenceAdmissions(treeId);
    closeKnownTreeRooms(treeId);
  }

  function rememberRooms(treeId: string, documentIds: readonly string[]): Set<string> {
    const rooms = new Set(documentIds);
    knownRooms.set(treeId, rooms);
    return rooms;
  }

  const invalidator: TreeRoomInvalidator = {
    trackAdmission(input) {
      if (closed || paused) throw pausedError();
      const now = deps.now();
      if (!Number.isFinite(input.expiresAt)) {
        throw new HttpError(401, 'Invalid or expired access token');
      }
      const knownHead = durableHeads.get(input.treeId);
      if (input.treeId !== '' && knownHead !== undefined && input.eventSeq < knownHead) {
        throw generationError();
      }
      if (input.treeId !== '') {
        knownTrees.add(input.treeId);
        if (knownHead === undefined) durableHeads.set(input.treeId, input.eventSeq);
      }
      const deadline = Math.min(input.expiresAt, now + CONNECTION_LIFETIME_MS);
      const key = admissionKey(input.connectionId, input.documentId);
      const previous = admissions.get(key);
      if (previous !== undefined) clearTimeout(previous.timer);
      const admission = {
        treeId: input.treeId,
        documentId: input.documentId,
        connectionId: input.connectionId,
        eventSeq: input.eventSeq,
        deadline,
        open: deadline > now,
        timer: setTimeout(() => {
          const current = admissions.get(key);
          if (current === undefined || !current.open) return;
          current.open = false;
          // This timer belongs only to this connection/document pair. It never
          // extends or cancels another token's deadline and never refreshes on
          // activity.
          closeAdmissionConnection(input.connectionId, input.documentId);
          // Production must supply `closeConnection` so this expiry closes only
          // the socket's document, never the whole room. The room-wide fallback
          // remains only for legacy/test doubles that cannot address one
          // connection.
          if (deps.closeConnection === undefined) deps.closeConnections(input.documentId);
        }, Math.max(0, deadline - now)),
      };
      admission.timer.unref();
      admissions.set(key, admission);
    },

    assertUpdateAllowed(connectionId, documentId, now = deps.now()) {
      if (paused) throw pausedError();
      const admission = admissions.get(admissionKey(connectionId, documentId));
      if (admission === undefined || !admission.open || now >= admission.deadline) {
        throw new HttpError(401, 'The collaboration connection is closed or expired', 'CollaborationConnectionExpired');
      }
      const head = durableHeads.get(admission.treeId);
      if (admission.treeId !== '' && head !== undefined && admission.eventSeq < head) {
        admission.open = false;
        throw generationError();
      }
    },

    hasOpenAdmission(connectionId, now = deps.now()) {
      for (const admission of admissions.values()) {
        if (admission.connectionId !== connectionId) continue;
        if (admission.open && now < admission.deadline) return true;
      }
      return false;
    },

    assertStoreAllowed(treeId, eventSeq) {
      if (paused) throw pausedError();
      const head = durableHeads.get(treeId);
      if (treeId !== '' && head !== undefined && eventSeq < head) {
        throw generationError();
      }
    },

    async invalidateTree(treeId, eventSeq) {
      if (closed) return;
      knownTrees.add(treeId);
      try {
        const [head, documentIds] = await Promise.all([
          deps.loadTreeEventHead(treeId),
          deps.listTreeContentDocumentIds(treeId),
        ]);
        if (!Number.isSafeInteger(head) || head < eventSeq) {
          throw new Error('The durable tree head is behind its invalidation hint');
        }
        durableHeads.set(treeId, Math.max(head, durableHeads.get(treeId) ?? 0));
        const rooms = rememberRooms(treeId, documentIds);
        fenceAdmissions(treeId);
        closeDocumentOnce(rooms);
      } catch (error) {
        pause(treeId);
        throw error instanceof HttpError ? error : new HttpError(
          503,
          'Durable tree head/rooms could not verify the invalidation',
          'TreeRoomReconciliationRequired',
        );
      }
    },

    reconcileNow() {
      if (closed) return Promise.resolve();
      if (reconciling !== null) return reconciling;
      const wasPaused = paused;
      const pass = (async () => {
        try {
          for (const treeId of knownTrees) {
            const [head, documentIds] = await Promise.all([
              deps.loadTreeEventHead(treeId),
              deps.listTreeContentDocumentIds(treeId),
            ]);
            if (!Number.isSafeInteger(head)) throw new Error('Invalid durable tree head');
            const previous = durableHeads.get(treeId);
            const rooms = rememberRooms(treeId, documentIds);
            if (wasPaused || (previous !== undefined && previous !== head)) {
              fenceAdmissions(treeId);
              closeDocumentOnce(rooms);
            }
            durableHeads.set(treeId, head);
          }
          paused = false;
        } catch (error) {
          pause();
          operationalError('TreeReconciliationFailed','hocuspocus:update');
          throw error;
        }
      })();
      reconciling = pass;
      // Clear only this pass, including a synchronously completed empty
      // startup pass. A Promise executor can finish before this statement, so
      // clearing inside that executor leaves a permanently cached no-op.
      void pass.then(
        () => { if (reconciling === pass) reconciling = null; },
        () => { if (reconciling === pass) reconciling = null; },
      );
      return pass;
    },

    close() {
      if (closed) return;
      closed = true;
      clearInterval(reconciliationTimer);
      for (const admission of admissions.values()) clearTimeout(admission.timer);
      admissions.clear();
    },

    releaseConnection(connectionId, documentId) {
      if (documentId !== undefined) {
        const key = admissionKey(connectionId, documentId);
        const admission = admissions.get(key);
        if (admission === undefined) return;
        clearTimeout(admission.timer);
        admissions.delete(key);
        return;
      }
      for (const [key, admission] of admissions) {
        if (admission.connectionId !== connectionId) continue;
        clearTimeout(admission.timer);
        admissions.delete(key);
      }
    },

    setBusHealthy(healthy) {
      if (!healthy) pause();
    },

    admissionAllowed() {
      return !closed && !paused;
    },
  };

  const reconciliationTimer = setInterval(() => {
    void invalidator.reconcileNow().catch(() => {
      // The failed pass has already paused admission and closed known rooms.
    });
  }, deps.reconciliationMs ?? DEFAULT_RECONCILIATION_MS);
  reconciliationTimer.unref();
  return invalidator;
}

const registered = new Set<TreeRoomInvalidator>();

/** Production registration; isolated unit invalidators stay unregistered. */
export function registerTreeRoomInvalidator(invalidator: TreeRoomInvalidator): () => void {
  registered.add(invalidator);
  return () => registered.delete(invalidator);
}

/** Shared post-commit hook used by existing writers without widening route APIs. */
export async function invalidateTreeRooms(treeId: string, eventSeq: number): Promise<void> {
  await Promise.all([...registered].map((invalidator) => invalidator.invalidateTree(treeId, eventSeq)));
}

export async function invalidateTreeAfterCommit(
  treeId: string,
  eventSeq: number,
  invalidator?: Pick<TreeRoomInvalidator, 'invalidateTree'>,
): Promise<void> {
  if (invalidator !== undefined) {
    await invalidator.invalidateTree(treeId, eventSeq);
    return;
  }
  await invalidateTreeRooms(treeId, eventSeq);
}
