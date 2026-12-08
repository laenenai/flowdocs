import {describe, expect, it} from 'vitest';

import {
  assertBoundedText, assertCommentBudget, createBoundedWorkScheduler,
  createPage, runWithinWorkBudget, INPUT_BUDGETS,
} from './input-budgets.js';

describe('input and result budgets', () => {
  it('measures normalized UTF-8 bytes independently of UTF-16 code units', () => {
    expect(() => assertBoundedText('é'.repeat(256), 512, 'query')).not.toThrow();
    expect(() => assertBoundedText('é'.repeat(257), 512, 'query')).toThrow(/budget/);
  });

  it('enforces comment/reply and quote limits', () => {
    expect(() => assertCommentBudget({body: 'a'.repeat(5000), quote: 'q'.repeat(2000)})).not.toThrow();
    expect(() => assertCommentBudget({body: 'a'.repeat(5001)})).toThrow(/comment/);
    expect(() => assertBoundedText('秘'.repeat(7000), 20 * 1024, 'comment 20 KiB')).toThrow(/20/);
    expect(() => assertCommentBudget({body: 'ok', quote: 'q'.repeat(2001)})).toThrow(/quote/);
  });

  it('paginates at 50 threads and 100 replies and caps result bytes', () => {
    expect(createPage(Array.from({length: 60}, (_, i) => i), 0, 50)).toEqual({items: Array.from({length: 50}, (_, i) => i), nextCursor: 50});
    expect(createPage(Array.from({length: 110}, (_, i) => i), 0, 100).nextCursor).toBe(100);
    expect(() => createPage(['x'.repeat(1024 * 1024 + 1)], 0, 50)).toThrow(/result/i);
  });

  it('stops cancelled work within two seconds', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runWithinWorkBudget(async () => 'hidden', {signal: controller.signal, budgetMs: 2000})).rejects.toThrow(/cancelled/i);
  });
});

describe('bounded tree polling', () => {
  it('coalesces, staggers, pauses hidden tabs and limits in-flight work', async () => {
    const jitter: number[] = [];
    const scheduler = createBoundedWorkScheduler({
      random: () => 0.5,
      jitter: (ms) => { jitter.push(ms); return Promise.resolve(); },
    });
    scheduler.setVisible(false);
    expect(await scheduler.schedule('section-a', async () => 1)).toBeNull();
    scheduler.setVisible(true);
    const running = Array.from({length: 8}, (_, i) => scheduler.schedule(`section-${i}`, async () => i));
    expect(await scheduler.schedule('overflow', async () => 9)).toBeNull();
    expect(await scheduler.schedule('section-0', async () => 10)).toBeNull();
    expect(jitter.every((ms) => ms === 250)).toBe(true);
    expect((await Promise.all(running)).filter((value) => value !== null)).toHaveLength(8);
    expect(INPUT_BUDGETS.maxInFlightPerTreeTab).toBe(8);
    scheduler.close();
  });
});
