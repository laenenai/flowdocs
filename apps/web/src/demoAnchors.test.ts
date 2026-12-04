// @vitest-environment node
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  ANCHOR_TYPES,
  ANCHOR_TYPE_IDS,
  resolveDemoAnchor,
  type DemoAnchorType,
} from './demoAnchors';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Advance past the resolver's maximum simulated backend latency. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(400);
  return promise;
}

describe('demo anchor catalogue', () => {
  it('exposes exactly the three demo types', () => {
    expect(ANCHOR_TYPE_IDS).toEqual(['customer', 'project', 'ticket']);
    expect(ANCHOR_TYPES.map((definition) => definition.type)).toEqual(
      ANCHOR_TYPE_IDS,
    );
  });

  it('gives every item the fields the renderer needs', () => {
    for (const definition of ANCHOR_TYPES) {
      expect(definition.items.length).toBeGreaterThan(0);
      for (const item of definition.items) {
        expect(item.id).toBeTruthy();
        expect(item.title).toBeTruthy();
        expect(item.subtitle).toBeTruthy();
        expect(item.href).toMatch(/^https:\/\//);
        expect(item.icon).toBeTruthy();
      }
    }
  });
});

describe('resolveDemoAnchor', () => {
  const known: Array<[DemoAnchorType, string, string, string]> = [
    ['customer', 'alice-johnson', 'Alice Johnson', 'Acme GmbH'],
    ['customer', 'bob-smith', 'Bob Smith', 'Northwind'],
    ['project', 'project-atlas', 'Project Atlas', 'Product launch'],
    [
      'project',
      'project-borealis',
      'Project Borealis',
      'Data platform migration',
    ],
    ['ticket', 'TICKET-1042', 'TICKET-1042', 'Renewal follow-up'],
    ['ticket', 'TICKET-1088', 'TICKET-1088', 'Onboarding'],
  ];

  it.each(known)(
    'resolves the known %s ref %s',
    async (anchorType, ref, title, subtitle) => {
      const item = await settle(resolveDemoAnchor(anchorType, ref));

      expect(item).not.toBeNull();
      expect(item).toMatchObject({
        id: ref,
        title,
        subtitle,
      });
      expect(item?.href).toMatch(/^https:\/\//);
      expect(item?.icon).toBeTruthy();
    },
  );

  it('waits for the simulated backend before resolving', async () => {
    const promise = resolveDemoAnchor('customer', 'alice-johnson');
    let settled = false;
    void promise.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(249);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(151);
    await expect(promise).resolves.toMatchObject({id: 'alice-johnson'});
  });

  it('returns null for an unknown ref on a known type', async () => {
    await expect(
      settle(resolveDemoAnchor('customer', 'nobody')),
    ).resolves.toBeNull();
    await expect(
      settle(resolveDemoAnchor('project', 'project-missing')),
    ).resolves.toBeNull();
    await expect(
      settle(resolveDemoAnchor('ticket', 'TICKET-9999')),
    ).resolves.toBeNull();
  });

  it('returns null for empty and oversized refs', async () => {
    await expect(
      settle(resolveDemoAnchor('customer', '   ')),
    ).resolves.toBeNull();
    await expect(
      settle(resolveDemoAnchor('customer', 'x'.repeat(513))),
    ).resolves.toBeNull();
  });

  it('rejects an unknown anchor type', async () => {
    await expect(
      resolveDemoAnchor('invoice', 'alice-johnson'),
    ).rejects.toThrow('Unknown anchor type');
    await expect(resolveDemoAnchor('', 'alice-johnson')).rejects.toThrow(
      'Unknown anchor type',
    );
  });
});
