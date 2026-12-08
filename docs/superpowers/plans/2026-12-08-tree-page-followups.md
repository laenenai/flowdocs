# Tree page follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix three defects in the merged Phase 1a tree page: live sync between tabs sharing a tree, viewer read-only enforcement, and outline click-to-section navigation.

**Architecture:** The shared Hocuspocus socket is correct, but provider creation must be StrictMode-safe: a discarded React mount must never attach a provider for a document that the replacement mount will own. Read-only must reach the Lexical editor via `editor.setEditable(false)`, not only UI chrome. The outline becomes in-page anchors to stable section ids.

**Tech Stack:** TypeScript, React 19, Hocuspocus 4.9, Lexical 0.54, Vitest, Playwright, existing dev server.

**Spec:** Bug reports from the Phase 1a local test; the merged design is `docs/superpowers/specs/2026-12-08-tree-history-time-travel-design.md`.

## Global Constraints

- Preserve one shared Hocuspocus WebSocket per tree page when the StrictMode-safe fix works. Fall back to one socket per editor only if required, and record the trade-off in the report.
- No new dependency. Playwright is already installed for local proof scripts.
- Do not change the server-side read-only authorization; the UI must align with it.
- Do not change tree history/restore behavior.
- Every task ends with focused tests passing and a commit.
- The dev server uses `DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/flowdoc_tree_dev`; the seeded tree is `1a52391b-fc77-4434-93a8-f429c2e6ea6d`.

## Review Focus

- A discarded StrictMode mount must not create or attach a provider that can close the replacement's document room.
- A token refresh must not recreate the provider or reconnect the document.
- Viewer typing must be impossible in the Lexical editor, not just hidden in the toolbar.
- Outline navigation must target the corresponding section, including after a tree refresh changes the visible node set.
- The sync proof must use two real browser pages, not two providers in one page.

---

### Task 1: StrictMode-safe shared-socket session

**Files:**
- Modify: `packages/react/src/useCollaborationSession.ts`
- Modify: `packages/react/src/useCollaborationSession.test.tsx`
- Create: `scripts/tree-two-tab-sync.mjs`

**Interfaces:**
- `useCollaborationSession(documentId, collabUrl, token?, onError?, socket?)` keeps its signature.
- Provider creation is deferred by one macrotask and cancelled by cleanup, so StrictMode's first discarded effect never constructs a provider.
- The token is read through a ref (`token: () => tokenRef.current`) so a token refresh does not recreate the provider.
- The cleanup still destroys the provider on real unmount.

- [ ] **Step 1: Write the failing StrictMode test**

In `useCollaborationSession.test.tsx`, add a test that renders the hook under `StrictMode` with a shared socket and fake timers. After advancing timers:
- exactly one `HocuspocusProvider` instance exists;
- it received `websocketProvider: socket`;
- `attach()` was called once;
- no discarded provider was constructed or attached.

Add a second test: rerender with a new token string; the provider instance and `attach()` count do not change.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w flowdoc -- src/useCollaborationSession.test.tsx`

Expected: FAIL because the effect creates providers synchronously and StrictMode constructs two.

- [ ] **Step 3: Defer provider creation and use a token ref**

In `useCollaborationSession`:
- keep `const tokenRef = useRef(token); tokenRef.current = token;`
- move the provider/session construction into a `setTimeout(..., 0)` inside the effect;
- set a `cancelled` flag in cleanup, clear the timer, and destroy the created session if it exists;
- pass `token: () => tokenRef.current` to both construction paths;
- keep the effect dependencies as `[collabUrl, documentId, socket]`.

The hook returns `session: null` for the first tick; the editor already renders its loading state.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w flowdoc -- src/useCollaborationSession.test.tsx`

Expected: PASS.

- [ ] **Step 5: Add the two-tab browser proof**

Create `scripts/tree-two-tab-sync.mjs` using Playwright:
- open two pages at `TREE_URL` (default the seeded tree);
- wait for `[contenteditable="true"]`;
- count Hocuspocus WebSockets per page (`ws.url().includes(':1234')`); assert one per page;
- type a unique marker in tab 1's first editor;
- wait up to 5 seconds for tab 2's first editor to contain the marker;
- fail with the observed texts if it does not.

- [ ] **Step 6: Run the browser proof**

Start the dev server if needed, then run:
`node scripts/tree-two-tab-sync.mjs`

Expected: `two-tab sync: ok`.

- [ ] **Step 7: Commit**

```bash
git add packages/react/src/useCollaborationSession.ts \
  packages/react/src/useCollaborationSession.test.tsx \
  scripts/tree-two-tab-sync.mjs
git commit -m "fix(editor): keep one shared-socket provider per document"
```

---

### Task 2: Enforce read-only in the Lexical editor

**Files:**
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Create: `packages/react/src/EditablePlugin.tsx`
- Create: `packages/react/src/EditablePlugin.test.tsx`
- Create: `scripts/tree-viewer-readonly.mjs`

**Interfaces:**
- `EditablePlugin({readOnly}: {readOnly: boolean})` uses `useLexicalComposerContext()` and calls `editor.setEditable(!readOnly)` on mount and whenever `readOnly` changes.
- `CollaborativeEditor` renders `<EditablePlugin readOnly={readOnly} />` inside `LexicalExtensionComposer`.

- [ ] **Step 1: Write the failing plugin test**

Mock `@lexical/react/LexicalComposerContext` to return a fake editor with a `setEditable` spy. Assert:
- `readOnly=true` calls `setEditable(false)`;
- `readOnly=false` calls `setEditable(true)`;
- changing the prop calls `setEditable` again.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w flowdoc -- src/EditablePlugin.test.tsx`

Expected: FAIL because the plugin does not exist.

- [ ] **Step 3: Implement `EditablePlugin` and wire it**

Add the plugin inside `LexicalExtensionComposer` before `EditorWorkspace`. Keep the existing `readOnly` prop plumbing for toolbars, section policy, comments, and host anchors.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w flowdoc -- src/EditablePlugin.test.tsx`

Expected: PASS.

- [ ] **Step 5: Add the viewer browser proof**

Create `scripts/tree-viewer-readonly.mjs`:
- open the spike page at `SPIKE_URL` (default `/dev/tree-spike?tree=<seeded id>`);
- select `Viewer` in the role control;
- wait for the section editor;
- assert the contenteditable has `contenteditable="false"` (Lexical sets it);
- focus/type and assert the text does not change;
- assert no provider status reports an authenticated write session (optional).

- [ ] **Step 6: Run the browser proof**

Run: `node scripts/tree-viewer-readonly.mjs`

Expected: `viewer read-only: ok`.

- [ ] **Step 7: Commit**

```bash
git add packages/react/src/CollaborativeEditor.tsx \
  packages/react/src/EditablePlugin.tsx \
  packages/react/src/EditablePlugin.test.tsx \
  scripts/tree-viewer-readonly.mjs
git commit -m "fix(editor): make the Lexical editor read-only for viewers"
```

---

### Task 3: Outline click-to-section navigation

**Files:**
- Modify: `apps/web/src/pages/TreePage.tsx`
- Modify: `apps/web/src/pages/TreeSpikePage.tsx`
- Modify: `apps/web/src/tree.ts`
- Modify: `apps/web/src/tree.test.ts`
- Modify: `apps/web/src/styles.css`
- Create: `scripts/tree-outline-navigation.mjs`

**Interfaces:**
- `sectionAnchorId(nodeId: string): string` returns a stable id (`section-${nodeId}`).
- Each rendered section carries `id={sectionAnchorId(node.id)}`.
- Each outline row is a link to that id (or a button calling `scrollIntoView`) and marks the current section with `aria-current`.
- Add `scroll-margin-top` so the section header is not hidden under the sticky topbar.

- [ ] **Step 1: Write the failing helper test**

In `tree.test.ts`, assert `sectionAnchorId('abc') === 'section-abc'` and that the helper is stable for the same id.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/web -- src/tree.test.ts`

Expected: FAIL because the helper does not exist.

- [ ] **Step 3: Implement the helper and the outline links**

Add the helper. In both tree pages, give each section the anchor id and wrap the outline label in an `<a href={`#${sectionAnchorId(node.id)}`}>`. Keep the outline list and depth indentation. Add a subtle `:target`/`aria-current` style.

- [ ] **Step 4: Run the web tests and typecheck**

Run: `npm test -w @lexical-collab/web -- src/tree.test.ts`

Run: `npm run typecheck -w @lexical-collab/web`

Expected: PASS.

- [ ] **Step 5: Add the outline browser proof**

Create `scripts/tree-outline-navigation.mjs`:
- open `TREE_URL`;
- click the outline link for the last visible section;
- assert the corresponding section is in the viewport (bounding box intersects the viewport) and the URL hash matches;
- repeat for the root section.

- [ ] **Step 6: Run the browser proof**

Run: `node scripts/tree-outline-navigation.mjs`

Expected: `outline navigation: ok`.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/pages/TreePage.tsx apps/web/src/pages/TreeSpikePage.tsx \
  apps/web/src/tree.ts apps/web/src/tree.test.ts apps/web/src/styles.css \
  scripts/tree-outline-navigation.mjs
git commit -m "feat(web): jump from the tree outline to the section"
```

---

### Task 4: Full verification and cleanup

**Files:**
- Delete: `scripts/tmp-sync-browser.mjs`, `scripts/tmp-sync-check.mjs` if they are still present.
- Modify: none.

- [ ] **Step 1: Run the full suite and typecheck**

```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test
npm run typecheck
npm run build
```

Expected: all green.

- [ ] **Step 2: Run all three browser proofs**

```bash
node scripts/tree-two-tab-sync.mjs
node scripts/tree-viewer-readonly.mjs
node scripts/tree-outline-navigation.mjs
```

Expected: all three print ok.

- [ ] **Step 3: Remove the temporary debug scripts**

Delete `scripts/tmp-sync-browser.mjs` and `scripts/tmp-sync-check.mjs`. Keep the three proof scripts and `scripts/tree-local-seed.mjs`.

- [ ] **Step 4: Commit**

```bash
git add -A scripts
git commit -m "test(web): keep the tree page follow-up proofs"
```

---

## Manual smoke check

Open the seeded tree page in two tabs, type in the same section, and confirm both update. Switch the spike page to Viewer and confirm typing is blocked. Click each outline row and confirm the matching section scrolls into view.
