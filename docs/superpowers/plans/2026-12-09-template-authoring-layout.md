# Template Authoring Full-Height Layout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the authoring controls into a left rail and let the manifest editor fill the remaining page height in the FlowDoc showcase.

**Architecture:** `TemplateAuthoring` becomes a two-column grid (rail + editor pane) with markup/CSS changes only; the host page gets a `page-authoring` flex class so the component receives the height left below the app header. Narrow screens collapse to one stacked column with a fixed-height editor.

**Tech Stack:** TypeScript, React 18, CodeMirror 6, Vitest + Testing Library, Vite, Playwright (manual visual check).

**Spec:** `docs/superpowers/specs/2026-12-09-template-authoring-layout-design.md`

## Global Constraints

- No state, handler, request, validation, or publish-logic changes. Only markup structure, CSS, the app page class, its test, and docs.
- Keep every accessible name/role exact: `Bucket`, `Scope`, `Format`, `Manifest source`, `Validate`, `Publish`, `Convert to JSON`/`Convert to YAML`, `Back`, `Load an existing template`, `Publish template`, `Confirm publish`, `Cancel`, `Continue`; roles `alert`, `status` (`Publish result`, `Validation result`), `dialog`.
- The textarea `SourceEditor` mock and all existing package behavior tests stay unchanged and passing.
- The publish dialog stays outside the rail/editor grid (sibling of both columns).
- No new dependencies; package version stays `0.1.0`.
- Desktop: editor fills the height below the header; the page does not scroll; the rail scrolls independently. ≤60rem: single column, page scrolls, editor ~60vh.
- The package must still work for a host that gives it no definite height: the editor keeps a usable minimum (`10rem`) and the layout remains a sane stacked/two-column block.

## Review Focus

1. **Full-height chain:** with `html/body/#root` only `min-height: 100%`, the page takes exactly the height below the header and the editor fills it without the body scrolling; a tall rail scrolls inside the rail.
2. **Narrow screens:** under 60rem the two columns stack, the editor gets a fixed ~60vh height, and the page scrolls normally.
3. **Accessibility:** the rail is an `<aside>` (complementary) that does not contain the editor; the editor is still a labelled multiline textbox; keyboard Tab-out still works; visible focus is not clipped by the rail's scroll container.
4. **Focus and dialog:** Publish/Continue focus restoration and the confirmation dialog are unaffected by moving buttons into a scrollable rail.
5. **Host fallback:** when the component is rendered without a definite-height parent (jsdom tests, a plain page), it does not collapse to zero height or overflow.

---

### Task 1: Two-column authoring layout in the package

**Files:**
- Modify: `packages/template-authoring/src/TemplateAuthoring.tsx`
- Modify: `packages/template-authoring/src/styles.css`
- Modify: `packages/template-authoring/src/TemplateAuthoring.test.tsx`
- Modify: `packages/template-authoring/README.md`

**Interfaces:**
- Consumes: existing `SourceEditor`, `ManifestPreview`, `PublishDialog`, state and handlers (unchanged).
- Produces: markup regions `.fta-rail` (`<aside>`, complementary) and `.fta-editor-pane` (`<section>`); the root `.fta-authoring` is a grid. No exported API change.

- [ ] **Step 1: Write the failing structure test**

In `TemplateAuthoring.test.tsx`, add (next to the existing render tests, using the same `client` fixture):

```tsx
it('keeps the controls in a rail beside the editor', () => {
  render(<TemplateAuthoring client={client} />);
  const rail = screen.getByRole('complementary');
  expect(within(rail).getByLabelText('Bucket')).toBeTruthy();
  expect(within(rail).getByRole('button', {name: 'Validate'})).toBeTruthy();
  expect(within(rail).getByRole('button', {name: 'Publish'})).toBeTruthy();
  expect(within(rail).queryByLabelText('Manifest source')).toBeNull();
  expect(screen.getByLabelText('Manifest source')).toBeTruthy();
});
```

`within` is already imported in this file; if not, add it to the `@testing-library/react` import.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w flowdoc-template-authoring -- src/TemplateAuthoring.test.tsx`

Expected: FAIL — no `complementary` role exists yet.

- [ ] **Step 3: Restructure the JSX**

Wrap the existing blocks without changing any props, handlers, or copy:

- Root stays `<div className="fta-authoring">`.
- Open `<aside className="fta-rail">` immediately inside it and move into it, in this order: `header.fta-header`, the `publish === 'published'` banner, the existing `.fta-row` controls block (keep its children; the row may stay but see Step 4 for its layout), the `missingBucket` hint, `.fta-actions`, the non-dialog `errorAlert` (`{dialogOpen ? null : errorAlert}`), and the valid `Validation result` block with `ManifestPreview`. Close the aside.
- After the aside, add `<section className="fta-editor-pane">` containing the existing `Manifest source` label, `<SourceEditor …>` with its current props, and the existing hint paragraph (same `id={sourceHintId}`). Close the section.
- Leave `{dialogOpen ? <PublishDialog …> : null}` as the last child of `.fta-authoring`, after the section.

No hook, state, effect, or handler line changes.

- [ ] **Step 4: Implement the layout CSS**

In `packages/template-authoring/src/styles.css`:

- `.fta-authoring`: replace `max-width: 60rem;` with `width: 100%; max-width: none; height: 100%; min-height: 0;` and set `display: grid; grid-template-columns: minmax(16rem, 20rem) minmax(0, 1fr); gap: 0.25rem 1.5rem; align-items: stretch;` (keep `color`/`font`). Remove the old column `flex-direction`/`gap` usage from the root.
- `.fta-rail`: `display: flex; flex-direction: column; gap: 0.9rem; min-width: 0; min-height: 0; overflow-y: auto; padding: 0 0.35rem 0.35rem 0.35rem;` so focus outlines are not clipped.
- `.fta-editor-pane`: `display: flex; flex-direction: column; gap: 0.25rem; min-width: 0; min-height: 0;`.
- `.fta-editor-pane > label` gets the existing `.fta-field > label` look (`font-size: 0.875rem; font-weight: 600;`).
- `.fta-rail .fta-row`: `display: grid; grid-template-columns: 1fr 1fr; gap: 0.6rem; align-items: start;` and `.fta-rail .fta-field`, `.fta-rail .fta-field-wide` get `min-width: 0;` (Load spans both columns: `.fta-rail .fta-field-wide { grid-column: 1 / -1; }`).
- `.fta-rail .fta-actions`: `display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem;` with `Validate` and `Publish` each `grid-column: 1 / -1` (use `:nth-child(-n + 2)`), so they are stacked full-width primary actions and Convert/Back sit below side by side.
- `.fta-editor`: replace `height: 22rem;` with `flex: 1 1 auto; min-height: 10rem;`.
- `.fta-header h1`: `margin: 0; font-size: 1.35rem;` and `.fta-header p`: `margin: 0.2rem 0 0; font-size: 0.875rem; color: #475569;` (these classes had no rules before).
- Add a `.fta-hint` rule: `margin: 0; font-size: 0.78rem; color: #475569;` and `.fta-rail .fta-hint { overflow-wrap: anywhere; }`.
- At the end of the file add:

```css
@media (max-width: 60rem) {
  .fta-authoring {
    grid-template-columns: minmax(0, 1fr);
    height: auto;
  }

  .fta-rail {
    overflow: visible;
    padding-right: 0;
    padding-left: 0;
  }

  .fta-editor {
    flex: none;
    height: 60vh;
  }
}
```

- [ ] **Step 5: Run the package tests**

Run: `npm test -w flowdoc-template-authoring`

Expected: all pass, including the new rail test and every existing load/convert/validate/publish/stale-race test.

- [ ] **Step 6: Typecheck and build**

Run:

```bash
npm run typecheck -w flowdoc-template-authoring
npm run build -w flowdoc-template-authoring
```

Expected: exit 0.

- [ ] **Step 7: Update the package README**

Add a "Layout" note near the editor section: the component renders a two-column workspace (controls rail + source editor); give it a definite-height flex parent for the editor to fill the page; below ~60rem it stacks with a ~60vh editor. Keep the keyboard/advisory/cutoff text unchanged.

- [ ] **Step 8: Commit**

```bash
git add packages/template-authoring/src/TemplateAuthoring.tsx \
  packages/template-authoring/src/styles.css \
  packages/template-authoring/src/TemplateAuthoring.test.tsx \
  packages/template-authoring/README.md
git commit -m "feat(template-authoring): move controls into a rail beside a full-height editor"
```

---

### Task 2: Full-height page in the showcase, and verification

**Files:**
- Modify: `apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/styles.css`

**Interfaces:**
- Consumes: `.fta-authoring` grid and its `height: 100%` contract from Task 1.
- Produces: `main.page.page-authoring` and a `.page-authoring` fill rule that gives the package its definite height.

- [ ] **Step 1: Update the failing page test**

In `TemplateAuthoringPage.test.tsx`, change:

```tsx
expect(main.className).toBe('page');
```

to:

```tsx
expect(main.className).toBe('page page-authoring');
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @flowdoc/app-web -- src/pages/TemplateAuthoringPage.test.tsx`

Expected: FAIL — `main.className` is still `page`.

- [ ] **Step 3: Add the class**

In `apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.tsx`, change `<main className="page">` to `<main className="page page-authoring">`.

- [ ] **Step 4: Add the fill CSS**

In `apps/flowdoc-app/web/src/styles.css`, immediately after the `.page` rule:

```css
/* Authoring uses the viewport height below the header: controls in a rail,
   the source editor filling the rest. The basis is a definite 0px (not the
   `flex: 1` percentage basis) so the page's height stays definite even
   though the app shell is min-height-only; otherwise the editor's content
   would size the shell and the document would scroll. */
.page-authoring {
  display: flex;
  flex: 1 1 0px;
  flex-direction: column;
  min-height: 0;
  max-width: 1400px;
  padding-bottom: 24px;
}

.page-authoring > .fta-authoring {
  flex: 1;
  min-height: 0;
}

@media (max-width: 60rem) {
  .page-authoring {
    flex: none;
  }
}
```

- [ ] **Step 5: Run the app test and typecheck**

Run:

```bash
npm test -w @flowdoc/app-web
npm run typecheck -w @flowdoc/app-web
```

Expected: all pass.

- [ ] **Step 6: Build and check the bundle is unchanged**

Run: `npm run app:build`

Expected: exit 0. The authoring chunk is still the only chunk containing `cm-editor`:

```bash
grep -rl "cm-editor" apps/flowdoc-app/web/dist/assets/*.js
```

Expected: only `TemplateAuthoringPage-*.js`.

- [ ] **Step 7: Browser check at desktop and narrow widths**

The stack is running (`npm run app:dev`, app http://localhost:5173, login `demo@flowdoc.local` / `flowdoc-demo`). With a one-off Playwright script (do not commit it), sign in via `scripts/app-browser.mjs`'s `signIn`, open `/templates/new`, and verify:

- At 1440×900: `document.scrollingElement.scrollHeight <= innerHeight + 1` (no page scroll); the editor's bounding box bottom is within ~40px of the viewport bottom; `.fta-rail` has `scrollHeight` possibly greater than `clientHeight` and `overflow-y` is `auto`; the rail's right edge is left of the editor's left edge.
- At 900×900: the rail and editor are stacked (`rail.bottom <= editor.top`), page `scrollHeight > innerHeight`, editor height ≈ 540px.
- Type a small valid manifest, Validate, Convert, and Publish still work (or reuse the running stack's existing templates). Capture the measured numbers in the report.

If the stack is unavailable, report the blocker; do not claim the visual check.

- [ ] **Step 8: Commit**

```bash
git add apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.tsx \
  apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.test.tsx \
  apps/flowdoc-app/web/src/styles.css
git commit -m "feat(web): let the authoring page fill the viewport height"
```
