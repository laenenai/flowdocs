# Continuous FlowDoc View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the tree page into a continuous FlowDoc reader with a compact, status-aware navigator and one inline live editor, using only the server-filtered sections.

**Architecture:** Keep `TreePage` as the state owner. Split the page into a sticky `TreeOutline` navigator, a continuous list of section cards, and a lazily loaded `SectionPreview`; activating a section swaps that one card into the existing `SectionEditor`. Preview content comes from the existing document markdown endpoint, converted with the editor package’s `markdownToHtml` and cached per content document.

**Tech Stack:** React 19, TypeScript, React Router, Vitest/Testing Library, Playwright, existing `@flowdoc/app-web` and `flowdoc` editor package.

**Spec:** `docs/superpowers/specs/2026-12-09-continuous-tree-view-design.md`

## Global Constraints

- User-facing copy: “Tree(s)” → “FlowDoc(s)”; “Template(s)” → “FlowDoc Template(s)”. Internal code/API/schema keeps `tree`.
- Render only `snapshot.nodes`; never synthesize ancestors or infer hidden sections.
- Exactly one live `SectionEditor` at a time.
- Section actions come only from server `authoring` hints.
- No new runtime dependency.
- Keep the existing SSE refresh, `If-Match` tree-version handling, review, comments, mentions, history, members, and CodeMirror authoring behavior.
- No API/schema changes; preview uses the existing markdown endpoint.
- Page max width `1280px`; prose measure `72ch`; navigator `300–360px`.
- Mobile below `1024px`: navigator becomes a drawer; document column full width.
- `prefers-reduced-motion` disables smooth scrolling.

## Review Focus

- A section-scoped snapshot must render only its section, with no outline rows for hidden nodes; clicking never requests a hidden node.
- A comment-only section must activate a read-only editor (comments available), not a dead static preview.
- Preview fetches must not burst past the markdown endpoint limiter; a 429 must back off/retry once and show an actionable error, never a blank section.
- Scroll-spy must never swap/unmount the active editor or change `aria-current` away from the active row.
- Empty, no-review (`review: 'none'`), and host-only sections must render without fabricated status or progress.

---

### Task 1: User-facing terminology

**Files:**
- Modify: `apps/flowdoc-app/web/src/pages/TreeGalleryPage.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreeGalleryPage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.tsx` (page copy only)

**Interfaces:**
- Produces: user-facing strings used by later tasks: “FlowDocs”, “FlowDoc Templates”, “New FlowDoc”, “Back to FlowDocs”, “FlowDoc version N”.

- [ ] **Step 1: Write the failing copy assertions**

In `TreeGalleryPage.test.tsx`, assert the heading is `FlowDocs`, the create button is `New FlowDoc`, the template section is `FlowDoc Templates`, and the empty list says `No FlowDocs yet.`
In `TreePage.test.tsx`, assert the back link is `Back to FlowDocs` and the version label is `FlowDoc version 1`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/pages/TreeGalleryPage.test.tsx src/pages/TreePage.test.tsx`
Expected: FAIL on the old “Trees” / “New document” / “Tree version” copy.

- [ ] **Step 3: Update the copy**

Change every user-facing “tree/trees/template” label in the gallery and tree page to FlowDoc/FlowDocs/FlowDoc Templates. Keep aria labels and code identifiers as they are. Update the authoring page heading/subcopy to say FlowDoc Template where it currently says template.

- [ ] **Step 4: Run the tests to verify they pass**

Run the Step 2 command. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/pages
git commit -m "feat(app): call documents FlowDocs in the UI"
```

---

### Task 2: Section preview data and component

**Files:**
- Create: `apps/flowdoc-app/web/src/api/preview.ts`
- Create: `apps/flowdoc-app/web/src/api/preview.test.ts`
- Create: `apps/flowdoc-app/web/src/components/SectionPreview.tsx`
- Create: `apps/flowdoc-app/web/src/components/SectionPreview.test.tsx`

**Interfaces:**
- Consumes: `apiRequest` from `api/client`; `markdownToHtml` from `flowdoc`.
- Produces:
  ```ts
  export type SectionPreviewState =
    | {status: 'idle'}
    | {status: 'loading'}
    | {status: 'ready'; html: string}
    | {status: 'error'; message: string};
  export async function loadSectionPreview(contentDocumentId: string): Promise<string>;
  export function rewriteAssetUrls(markdown: string, contentDocumentId: string): string;
  export function SectionPreview(props: {
    contentDocumentId: string;
    active: boolean;
    onActivate(): void;
    canActivate: boolean;
  }): JSX.Element;
  ```

- [ ] **Step 1: Write the failing API tests**

`preview.test.ts`:
- `loadSectionPreview` requests `/api/documents/<id>/markdown`, returns `markdown`, and retries exactly once on a 429 after a delay (fake timers).
- `rewriteAssetUrls` turns `![x](asset:00000000-0000-4000-8000-000000000001)` into `![x](/api/documents/<id>/assets/00000000-0000-4000-8000-000000000001)` and leaves ordinary URLs unchanged.

- [ ] **Step 2: Write the failing component tests**

`SectionPreview.test.tsx`:
- shows a loading skeleton, then sanitized content from `markdownToHtml`;
- clicking the preview calls `onActivate` only when `canActivate`;
- a 429-then-success fetch renders content; a persistent error shows `Could not load this section preview` and a Retry button;
- an empty markdown renders `This section is empty.`

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/api/preview.test.ts src/components/SectionPreview.test.tsx`
Expected: FAIL on missing modules.

- [ ] **Step 4: Implement the client and component**

Implement `loadSectionPreview` with one 429 retry (1200ms) and a typed error. Implement `rewriteAssetUrls` with the exact route above. `SectionPreview` fetches once per `contentDocumentId` while mounted, aborts on unmount, renders `markdownToHtml` via `dangerouslySetInnerHTML`, and uses a button/role for activation only when allowed.

- [ ] **Step 5: Run the tests to verify they pass**

Run the Step 3 command. Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/web/src/api/preview.ts apps/flowdoc-app/web/src/api/preview.test.ts \
  apps/flowdoc-app/web/src/components/SectionPreview.tsx apps/flowdoc-app/web/src/components/SectionPreview.test.tsx
git commit -m "feat(app): add lazy section previews"
```

---

### Task 3: Compact status-aware navigator

**Files:**
- Modify: `apps/flowdoc-app/web/src/components/TreeOutline.tsx`
- Modify: `apps/flowdoc-app/web/src/components/TreeOutline.test.tsx`

**Interfaces:**
- Consumes: `TreeSectionRequirement` from `api/review`.
- Produces:
  ```ts
  export type TreeOutlineStatus = {
    state: TreeSectionReviewState;
    blockingFailures: number;
  };
  export type TreeOutlineProps = {
    nodes: TreeNode[];
    rootId: string;
    activeId: string | null;
    visibleId: string | null;
    statusByNode: ReadonlyMap<string, TreeOutlineStatus>;
    onActivate(nodeId: string): void;
    onAdd(...): void; // unchanged signature
    onRename(...): void;
    onMove(...): void;
    onRemove(...): void;
  };
  ```

- [ ] **Step 1: Write the failing navigator tests**

In `TreeOutline.test.tsx`:
- renders root-first rows with disclosure buttons and one status chip per row from `statusByNode`; no chip for a node with no status;
- `visibleId` gets a subtle class, `activeId` gets `aria-current="true"`; scroll changes only `visibleId`;
- `⋯` opens a menu with only server-allowed actions; Escape closes and returns focus;
- `↑/↓/→/←/Enter/Home/End` move/expand/collapse/activate;
- a section-scoped single-node snapshot renders one row and no add-at-root tree structure.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/components/TreeOutline.test.tsx`
Expected: FAIL on the missing props/behaviors.

- [ ] **Step 3: Implement the compact navigator**

Replace inline action rows with a single `⋯` menu. Keep `orderNodes` pre-order and authorization checks. Add collapse state per node, status chips (text + tone, no color-only meaning), and keyboard handling. Do not render a chip for `review: 'none'`/missing status.

- [ ] **Step 4: Run the tests to verify they pass**

Run the Step 2 command. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/components/TreeOutline.tsx apps/flowdoc-app/web/src/components/TreeOutline.test.tsx
git commit -m "feat(app): make the outline a compact navigator"
```

---

### Task 4: Continuous document page

**Files:**
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.test.tsx`
- Create: `apps/flowdoc-app/web/src/hooks/useSectionSpy.ts`
- Create: `apps/flowdoc-app/web/src/hooks/useSectionSpy.test.ts`

**Interfaces:**
- Consumes: `TreeOutline`, `SectionPreview`, `SectionEditor`, `TreeReviewPanel`, `HistoryPanel`.
- Produces:
  ```ts
  export function useSectionSpy(input: {
    nodeIds: string[];
    enabled: boolean;
    onVisible(nodeId: string): void;
  }): { register(nodeId: string): (element: HTMLElement | null) => void };
  ```

- [ ] **Step 1: Write the failing page tests**

In `TreePage.test.tsx`:
- all visible sections render in order with headings/status and only one `SectionEditor` (the active one);
- activating a section swaps only that card to `SectionEditor`; other cards stay previews;
- clicking an outline row scrolls the section into view and activates it;
- scroll-spy sets `visibleId` but does not change `activeId` or unmount the editor;
- a comment-only section activates a read-only editor; a section with neither edit nor comment stays a preview;
- section-scoped snapshot renders one section and no extra outline entries;
- empty FlowDoc shows `Add the first section` when authoring is allowed.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx src/hooks/useSectionSpy.test.ts`
Expected: FAIL on the single-section layout.

- [ ] **Step 3: Implement the continuous layout**

Render a `<section id={`node-${node.id}`}>` per `snapshot.nodes` in pre-order. Keep `activeId` and `visibleId` separate. Mount `SectionPreview` for inactive nodes and `SectionEditor` for the active node; use the existing editor key. Put the tree-wide `TreeReviewPanel` and `HistoryPanel` in a rail below/next to the active section. Keep mutations/SSE/refresh logic and the members/mentions/commands wiring.

Implement `useSectionSpy` with IntersectionObserver, a sticky-header root margin, and reduced-motion-aware programmatic scrolling.

- [ ] **Step 4: Run the tests to verify they pass**

Run the Step 2 command. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/pages/TreePage.tsx apps/flowdoc-app/web/src/pages/TreePage.test.tsx \
  apps/flowdoc-app/web/src/hooks/useSectionSpy.ts apps/flowdoc-app/web/src/hooks/useSectionSpy.test.ts
git commit -m "feat(app): render a continuous FlowDoc with inline editing"
```

---

### Task 5: Styling, accessibility, and browser proof

**Files:**
- Modify: `apps/flowdoc-app/web/src/styles.css`
- Modify: `scripts/app-tree-e2e.mjs`

**Interfaces:**
- Consumes: the class names from Tasks 3–4.
- Produces: no new API.

- [ ] **Step 1: Write the failing browser assertions**

In `scripts/app-tree-e2e.mjs`, after creating the structured tree:
- assert every required section heading is visible without clicking;
- assert the outline shows a status chip and the active row;
- click a section in the outline and assert it becomes the editor while another stays a preview;
- assert scroll-spy highlights but does not switch the editor.

- [ ] **Step 2: Run the proof to verify it fails**

Run: `APP_ISOLATED=1 node scripts/app-tree-e2e.mjs`
Expected: FAIL on the old single-section layout.

- [ ] **Step 3: Implement the styles and fix the proof**

Add:
- `.tree-page` max width `1280px`;
- `.tree-workspace` sticky `300–360px` navigator + document column;
- `.flowdoc-section` spacing, heading hierarchy, anchor scroll margin;
- `.tree-outline` compact rows/status chips/menu/drawer;
- `72ch` prose measure inside preview/editor;
- `@media (max-width: 1024px)` drawer layout;
- visible focus rings and reduced-motion scroll.

Update the proof's selectors and add the new assertions.

- [ ] **Step 4: Run the proof and the full app suite**

```bash
APP_ISOLATED=1 node scripts/app-tree-e2e.mjs
npm test -w @flowdoc/app-web
npm run typecheck -w @flowdoc/app-web
npm run build -w @flowdoc/app-web
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/styles.css scripts/app-tree-e2e.mjs
git commit -m "feat(app): style and prove the continuous FlowDoc view"
```

---

## Self-Review

- Spec coverage: continuous sections (Tasks 4–5), server-filtered visibility (Task 4),
  compact navigator/status/actions/keyboard (Task 3), previews without per-section
  sockets (Task 2), page width and mobile drawer (Task 5), terminology (Task 1),
  review/history rail (Task 4), empty/no-review states (Tasks 3–4), indent deferred
  (separate plan, per spec).
- Step scan: each step names the exact test/command; code bodies left to the
  implementer except the pinned copy, routes, and type shapes.
- Type consistency: `TreeOutlineStatus`, `useSectionSpy`, `loadSectionPreview`, and
  `rewriteAssetUrls` are defined once and consumed by name in later tasks.
- Review Focus: each line has a test in Tasks 2–4.
- Proportion: five tasks, each independently testable and reviewable.
