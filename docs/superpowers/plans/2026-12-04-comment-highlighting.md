# Comment Highlighting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make unresolved comment ranges visibly highlighted and link the active comment thread between the document, the comments panel, and the block gutter.

**Architecture:** `MarkStateExtension` already emits `mark` / `markOverlap` theme classes and `data-lexical-mark-ids` on marked leaves. This plan adds those theme classes and CSS, then toggles an active class on the leaves of the thread being hovered or focused. No document-model or comments-adapter changes.

**Tech Stack:** React 19, Lexical 0.54.0, `@lexical/mark`, Playwright E2E, tsup, TypeScript.

**Spec:** Approved short design from the 2026-12-04 conversation; the resulting decision is recorded in `docs/DECISION_LOG.md` by Task 3.

## Global Constraints

- Keep every Lexical package at `0.54.0`; do not change dependency versions.
- Highlights are theme CSS and DOM classes only. Do not write highlight state into Yjs, Lexical nodes, or the comments API.
- Keep all CSS classes namespaced with `lce-`.
- The workspace is not a git repository; use the listed verification commands as checkpoints instead of commits.
- `npm run e2e` requires the dev stack (`npm run dev`) and a fresh React package build (`npm run build -w @lexical-collab/react`).
- Resolved threads stay hidden, as today.

## Review Focus

- A comment spanning several blocks or wrapped lines must highlight every line cleanly and not disturb line height.
- Two overlapping comment threads must remain visually distinguishable from one thread.
- Hovering a thread card and then leaving it must clear the active highlight.
- Resolving a thread must remove its normal and active highlights while keeping the ids in the document.
- Highlighted text must remain readable; amber must be light enough that bold and link colours still have contrast.

---

### Task 1: Always-on comment highlight

**Files:**
- Modify: `packages/react/src/extensions.ts`
- Modify: `packages/react/src/editor.css`
- Test: `scripts/e2e.mjs`

**Interfaces:**
- Consumes: `MarkStateExtension`'s `theme.mark` and `theme.markOverlap` configuration keys.
- Produces: CSS classes `lce-comment-mark` and `lce-comment-mark-overlap` on marked leaves.

- [ ] **Step 1: Add the failing E2E assertion**

After the existing `console.log('comment create: ok');`, add:

```js
const commentMark = pageA.locator('.lce-comment-mark').first();
await commentMark.waitFor({timeout: 15000});
const markBackground = await commentMark.evaluate(
  (element) => getComputedStyle(element).backgroundColor,
);
if (markBackground === 'rgba(0, 0, 0, 0)' || markBackground === 'transparent') {
  throw new Error('Comment mark has no visible background');
}
console.log('comment highlight: ok');
```

- [ ] **Step 2: Run the E2E test to verify it fails**

Run: `npm run e2e`
Expected: FAIL while waiting for `.lce-comment-mark`, because `editorTheme` has no `mark` class.

- [ ] **Step 3: Add the theme classes**

In `packages/react/src/extensions.ts`, add these keys to `editorTheme` (order does not matter):

```ts
mark: 'lce-comment-mark',
markOverlap: 'lce-comment-mark-overlap',
```

- [ ] **Step 4: Add the highlight CSS**

Append a commented section to `packages/react/src/editor.css`:

```css
/* -------------------------------------------------------------------------
 * Comment marks
 * ---------------------------------------------------------------------- */

.lce-comment-mark {
  background-color: rgb(254 243 199 / 72%);
  border-bottom: 1.5px solid rgb(245 158 11 / 55%);
  border-radius: 3px;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
  padding: 0 0.08em;
  transition:
    background-color 120ms ease,
    box-shadow 120ms ease;
}

.lce-comment-mark-overlap {
  background-color: rgb(253 230 138 / 85%);
  border-bottom-color: rgb(217 119 6 / 75%);
  box-shadow: inset 0 2px 0 rgb(96 165 250 / 30%);
}

.lce-comment-mark--active {
  background-color: #fde68a;
  box-shadow: 0 0 0 2px rgb(245 158 11 / 35%);
}
```

- [ ] **Step 5: Rebuild and run E2E**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: PASS, including `comment highlight: ok`.

---

### Task 2: Active thread highlight linked to panel and gutter

**Files:**
- Modify: `packages/react/src/comments/CommentMarks.ts`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Modify: `packages/react/src/comments/CommentsPanel.tsx`
- Modify: `packages/react/src/BlockGutter.tsx`
- Modify: `packages/react/src/editor.css`
- Test: `scripts/e2e.mjs`

**Interfaces:**
- Consumes: `MarkStateExtension` output `markIDNodeKeys: ReadonlySignal<ReadonlyMap<string, readonly NodeKey[]>>`; `editor.getElementByKey(key)`.
- Produces:
  - `useHighlightCommentThread(threadId: string | null): void` in `CommentMarks.ts`.
  - `CommentsPanelProps.onHoverThread?: (threadId: string | null) => void`.
  - `BlockGutterProps.onHoverThread?: (threadId: string | null) => void`.

- [ ] **Step 1: Add the failing E2E assertion**

After the `comment highlight: ok` log, add:

```js
await commentsPanel.locator('.lce-comment-card').first().hover();
await pageA.locator('.lce-comment-mark--active').first().waitFor({
  timeout: 15000,
});
await pageA.mouse.move(5, 5);
await pageA
  .locator('.lce-comment-mark--active')
  .first()
  .waitFor({state: 'detached', timeout: 15000});
console.log('active comment highlight: ok');
```

After the existing `comment resolve: ok` log, add this regression guard:

```js
await pageA
  .locator('.lce-comment-mark')
  .first()
  .waitFor({state: 'detached', timeout: 15000});
console.log('resolved highlight hidden: ok');
```

- [ ] **Step 2: Run the E2E test to verify it fails**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: FAIL while waiting for `.lce-comment-mark--active`.

- [ ] **Step 3: Add the active-highlight hook**

In `packages/react/src/comments/CommentMarks.ts`, add:

```ts
/**
 * Adds the active class to every marked leaf belonging to one thread while it
 * is hovered or focused, then removes it when the thread changes.
 */
export function useHighlightCommentThread(threadId: string | null): void {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (!threadId) {
      return;
    }

    const output = getExtensionDependencyFromEditor(
      editor,
      MarkStateExtension,
    ).output;

    let elements: HTMLElement[] = [];
    const apply = () => {
      for (const element of elements) {
        element.classList.remove('lce-comment-mark--active');
      }
      elements = (output.markIDNodeKeys.value.get(threadId) ?? [])
        .map((key) => editor.getElementByKey(key))
        .filter((element): element is HTMLElement => element !== null);
      for (const element of elements) {
        element.classList.add('lce-comment-mark--active');
      }
    };

    apply();
    const unregister = editor.registerUpdateListener(apply);

    return () => {
      unregister();
      for (const element of elements) {
        element.classList.remove('lce-comment-mark--active');
      }
      elements = [];
    };
  }, [editor, threadId]);
}
```

- [ ] **Step 4: Wire the active thread in `CollaborativeEditor.tsx`**

Import the hook alongside the existing comment-mark imports:

```ts
import {
  useFocusCommentThread,
  useHighlightCommentThread,
  useSyncCommentMarks,
} from './comments/CommentMarks';
```

Inside `EditorWorkspace`, after the existing `focusCommentThread` line, add:

```ts
const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
useHighlightCommentThread(activeCommentId);
```

Pass `onHoverThread={setActiveCommentId}` to both `CommentsPanel` and `BlockGutter`.

- [ ] **Step 5: Add hover callbacks to `CommentsPanel`**

In `CommentsPanelProps`, add:

```ts
onHoverThread?: (threadId: string | null) => void;
```

In `ThreadCardProps`, add:

```ts
onHover: () => void;
onHoverEnd: () => void;
```

On the `<article>` element, add:

```tsx
onPointerEnter={onHover}
onPointerLeave={onHoverEnd}
```

Pass these from `CommentsPanel`:

```tsx
onHover={() => onHoverThread?.(thread.id)}
onHoverEnd={() => onHoverThread?.(null)}
```

Also call `onHoverThread?.(thread.id)` inside the quote button's `onClick` before `onFocus()`, so keyboard/click focus also highlights.

- [ ] **Step 6: Add hover callback to `BlockGutter`**

In `BlockGutterProps`, add:

```ts
onHoverThread?: (threadId: string | null) => void;
```

On the comment badge button, add:

```tsx
onPointerEnter={() => onHoverThread?.(threadIds[0])}
onPointerLeave={() => onHoverThread?.(null)}
```

Also call `onHoverThread?.(threadIds[0])` in its `onClick`.

- [ ] **Step 7: Rebuild and run E2E**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: PASS, including `comment highlight: ok` and `active comment highlight: ok`.

---

### Task 3: Documentation and full verification

**Files:**
- Modify: `docs/DECISION_LOG.md`
- Modify: `README.md`
- Update: `docs/screenshots/editor-e2e.png`
- Update: `docs/screenshots/block-gutter-comments.png`

**Interfaces:**
- Consumes: the completed highlight behaviour from Tasks 1 and 2.
- Produces: documented behaviour and fresh evidence.

- [ ] **Step 1: Record the decision**

In `docs/DECISION_LOG.md`, extend D12 (“Comments are an injected adapter…”) with a short paragraph:

```md
**Highlighting:** Unresolved marks render with `theme.mark` / `theme.markOverlap`
(amber wash, denser overlap). Hovering a thread card, quote, or gutter badge
temporarily adds `lce-comment-mark--active` to that thread's leaves. Resolved
threads remain hidden because `isMarkIDShown` excludes them.
```

- [ ] **Step 2: Document it for consumers**

In the README comments section, add:

```md
Open comment ranges are highlighted in amber; hovering a thread card or its
gutter badge strengthens only that thread's highlight. Resolved threads stay
hidden until reopened.
```

- [ ] **Step 3: Run the full verification suite**

Run each of:

```bash
npm run typecheck
npm test
npm run build
npm run smoke:collab
npm run smoke:history
npm run smoke:mcp
npm run e2e
```

Expected: every command exits `0`; E2E prints `comment highlight: ok` and `active comment highlight: ok`.

- [ ] **Step 4: Refresh the screenshots**

Run the existing E2E to regenerate `docs/screenshots/editor-e2e.png`. For
`docs/screenshots/block-gutter-comments.png`, reopen one resolved thread in the
sandbox and hover the first commented block so the badge and active highlight
are visible.
