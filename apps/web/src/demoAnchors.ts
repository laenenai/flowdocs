/**
 * Fake host backend for the anchor sandbox.
 *
 * The editor only ever stores an opaque `ref` (plus the display label/type).
 * A real host would resolve that ref against its own API and authorization
 * model; here we use an in-memory catalogue with a small artificial latency so
 * the renderer's loading state is visible.
 */

export type DemoAnchorType = 'customer' | 'project' | 'ticket';

export type DemoAnchorItem = {
  id: string;
  title: string;
  subtitle: string;
  href: string;
  icon: string;
};

export type DemoAnchorTypeDefinition = {
  type: DemoAnchorType;
  label: string;
  description: string;
  icon: string;
  items: readonly DemoAnchorItem[];
};

export const ANCHOR_TYPES: readonly DemoAnchorTypeDefinition[] = [
  {
    type: 'customer',
    label: 'Customer',
    description: 'CRM account',
    icon: '👤',
    items: [
      {
        id: 'alice-johnson',
        title: 'Alice Johnson',
        subtitle: 'Acme GmbH',
        href: 'https://crm.example.com/customers/alice-johnson',
        icon: '👤',
      },
      {
        id: 'bob-smith',
        title: 'Bob Smith',
        subtitle: 'Northwind',
        href: 'https://crm.example.com/customers/bob-smith',
        icon: '👤',
      },
    ],
  },
  {
    type: 'project',
    label: 'Project',
    description: 'Delivery project',
    icon: '📁',
    items: [
      {
        id: 'project-atlas',
        title: 'Project Atlas',
        subtitle: 'Product launch',
        href: 'https://projects.example.com/projects/atlas',
        icon: '📁',
      },
      {
        id: 'project-borealis',
        title: 'Project Borealis',
        subtitle: 'Data platform migration',
        href: 'https://projects.example.com/projects/borealis',
        icon: '📁',
      },
    ],
  },
  {
    type: 'ticket',
    label: 'Ticket',
    description: 'Support ticket',
    icon: '🎫',
    items: [
      {
        id: 'TICKET-1042',
        title: 'TICKET-1042',
        subtitle: 'Renewal follow-up',
        href: 'https://support.example.com/tickets/TICKET-1042',
        icon: '🎫',
      },
      {
        id: 'TICKET-1088',
        title: 'TICKET-1088',
        subtitle: 'Onboarding',
        href: 'https://support.example.com/tickets/TICKET-1088',
        icon: '🎫',
      },
    ],
  },
];

/** Anchor type allowlist shared with the editor config. */
export const ANCHOR_TYPE_IDS: DemoAnchorType[] = ANCHOR_TYPES.map(
  (definition) => definition.type,
);

const MIN_FETCH_DELAY_MS = 250;
const MAX_FETCH_DELAY_MS = 400;

/** Mirrors the host renderer's ref cap so lookups stay cheap and bounded. */
const MAX_REF_LENGTH = 512;

function fetchDelayMs(): number {
  return (
    MIN_FETCH_DELAY_MS +
    Math.floor(Math.random() * (MAX_FETCH_DELAY_MS - MIN_FETCH_DELAY_MS + 1))
  );
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Resolves an anchor ref from the fake host backend.
 *
 * Unknown anchor types reject, matching a host endpoint that does not exist.
 * A known type with an unknown/oversized/invalid ref resolves `null`, which the
 * renderer shows as a safe "not found" state.
 */
export async function resolveDemoAnchor(
  anchorType: string,
  ref: string,
): Promise<DemoAnchorItem | null> {
  const definition = ANCHOR_TYPES.find(
    (candidate) => candidate.type === anchorType,
  );
  if (definition === undefined) {
    throw new Error(`Unknown anchor type: ${String(anchorType).slice(0, 32)}`);
  }

  await wait(fetchDelayMs());

  if (typeof ref !== 'string') {
    return null;
  }
  const normalized = ref.trim();
  if (normalized === '' || normalized.length > MAX_REF_LENGTH) {
    return null;
  }

  return (
    definition.items.find((item) => item.id === normalized) ?? null
  );
}
