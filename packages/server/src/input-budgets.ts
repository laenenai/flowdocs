import {TextEncoder} from 'node:util';

export const INPUT_BUDGETS = Object.freeze({
  queryBytes: 512, replacementBytes: 16 * 1024, snippetBytes: 512,
  commentUnits: 5000, commentBytes: 20 * 1024, quoteUnits: 2000, quoteBytes: 8 * 1024,
  resultBytes: 1024 * 1024, scanBytes: 2 * 1024 * 1024, maxMatches: 2000,
  workMs: 2000, maxInFlightPerTreeTab: 8, maxJitterMs: 500,
});
const encoder = new TextEncoder();

export function normalizedUtf8Bytes(value: string): number {
  return encoder.encode(value.normalize('NFKC')).byteLength;
}

export function assertBoundedText(value: unknown, maxBytes: number, field: string): asserts value is string {
  if (typeof value !== 'string' || normalizedUtf8Bytes(value) > maxBytes) {
    throw new Error(`${field} exceeds its input budget of ${maxBytes} normalized UTF-8 bytes`);
  }
}

export function assertCommentBudget(input: {body: unknown; quote?: unknown}): void {
  if (typeof input.body !== 'string' || input.body.length > INPUT_BUDGETS.commentUnits) {
    throw new Error('comment exceeds the 5000-code-unit budget');
  }
  assertBoundedText(input.body, INPUT_BUDGETS.commentBytes, 'comment (20 KiB)');
  if (input.quote !== undefined) {
    if (typeof input.quote !== 'string' || input.quote.length > INPUT_BUDGETS.quoteUnits) {
      throw new Error('quote exceeds the 2000-code-unit budget');
    }
    assertBoundedText(input.quote, INPUT_BUDGETS.quoteBytes, 'quote (8 KiB)');
  }
}

export function createPage<T>(values: readonly T[], cursor: number, pageSize: number): {items: T[]; nextCursor: number | null} {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || ![50, 100].includes(pageSize)) throw new Error('Invalid pagination budget');
  const items = values.slice(cursor, cursor + pageSize);
  if (encoder.encode(JSON.stringify(items)).byteLength > INPUT_BUDGETS.resultBytes) throw new Error('Result projection exceeds its 1 MiB budget');
  return {items, nextCursor: cursor + pageSize < values.length ? cursor + pageSize : null};
}

export async function runWithinWorkBudget<T>(work: (signal: AbortSignal) => Promise<T>, input: {signal?: AbortSignal; budgetMs?: number}): Promise<T> {
  const budget = Math.min(INPUT_BUDGETS.workMs, Math.max(1, input.budgetMs ?? INPUT_BUDGETS.workMs));
  if (input.signal?.aborted === true) throw new Error('Work cancelled');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listener: (() => void) | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    const stop = (error: Error) => {
      if (!controller.signal.aborted) controller.abort(error);
      reject(error);
    };
    timer = setTimeout(() => stop(new Error('Work budget exceeded')), budget);
    timer.unref();
    listener = () => stop(new Error('Work cancelled'));
    input.signal?.addEventListener('abort', listener, {once: true});
  });
  try {
    return await Promise.race([Promise.resolve().then(() => work(controller.signal)), guard]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (listener !== undefined) input.signal?.removeEventListener('abort', listener);
  }
}

/** One coalesced poll per section, eight total per tree/tab, hidden tabs idle. */
export function createBoundedWorkScheduler(deps: {
  random?: () => number;
  jitter?: (ms: number) => Promise<void>;
} = {}) {
  const random = deps.random ?? Math.random;
  const jitter = deps.jitter ?? ((ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  }));
  const pending = new Set<string>();
  const active = new Set<string>();
  let visible = true;
  let closed = false;
  return {
    setVisible(value: boolean) { visible = value; },
    async schedule<T>(sectionId: string, work: () => Promise<T>): Promise<T | null> {
      if (closed || !visible || pending.has(sectionId) || active.has(sectionId) || pending.size + active.size >= INPUT_BUDGETS.maxInFlightPerTreeTab) return null;
      pending.add(sectionId);
      try {
        await jitter(Math.floor(Math.max(0, Math.min(0.999999, random())) * (INPUT_BUDGETS.maxJitterMs + 1)));
        if (closed || !visible) return null;
        pending.delete(sectionId);
        active.add(sectionId);
        return await work();
      } finally {
        pending.delete(sectionId);
        active.delete(sectionId);
      }
    },
    close() { closed = true; pending.clear(); active.clear(); },
  };
}
