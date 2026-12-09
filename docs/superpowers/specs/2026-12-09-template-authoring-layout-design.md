# Template authoring full-height layout — design

## Intent

The authoring surface currently stacks the page title, setup controls,
actions, validation feedback, and the manifest preview above a fixed-height
(`22rem`) source editor. On a normal laptop the editor is the smallest thing
on the page even though it is where all the work happens. Make the editor
fill the available page height and move every other control into a left
rail, so the source has the room and the setup stays in view.

## Goals

- The source editor fills the viewport height below the app header; the page
  itself does not scroll at desktop sizes.
- Bucket, scope, format, template loading, Validate/Publish/Convert/Back,
  hints, errors, and the validated-manifest preview live in a left rail.
- The rail scrolls independently when its content is taller than the
  viewport (long error lists, a large preview).
- One shared package change; the Go showcase gets it through
  `flowdoc-template-authoring` with only a page wrapper class.
- No state, request, validation, or publish logic changes; accessible names
  and the publish dialog are untouched.

## Non-goals

- A collapsible/hideable rail, saved width preferences, or a settings panel.
- A new editor layout on the document/tree pages.
- Changing the 256 KiB cap, the 128 KiB assistance cutoff, or any server
  behavior.
- Adding a mobile-specific toolbar; narrow screens simply stack.

## Approaches considered

1. **Fixed left rail + full-height editor (chosen).** Two-column grid inside
   `.fta-authoring`; everything except the editor goes in the rail. The host
   page gets a fill class so the component can take the remaining viewport
   height. Straightforward, keeps "all the rest on the left", and degrades to
   a single stacked column.
2. **Collapsible left panel.** Same rail plus a toggle to reclaim width.
   Rejected: extra state/interaction for a benefit the fixed rail already
   covers at typical widths.
3. **Compact top toolbar, full-height editor.** Smallest change, but it does
   not move the controls to the left, which is the request.

## How it is built (decided)

### `packages/template-authoring/src/TemplateAuthoring.tsx`

Markup only; no hooks or handlers change.

```
<div class="fta-authoring">
  <aside class="fta-rail">
    header (h1 + tagline)
    published banner (when published)
    controls: Bucket, Scope, Format, Load an existing template (+ hint)
    missing-bucket hint
    actions: Validate, Publish, Convert, Back
    error alert (when not dialog-open)
    validation status + ManifestPreview (when valid)
  </aside>
  <section class="fta-editor-pane">
    label "Manifest source"
    SourceEditor
    character/advisory hint
  </section>
</div>
```

- The "Manifest source" label stays a visible label id pointing at the
  editor's `aria-labelledby`; the hint keeps its id.
- Roles (`alert`, `status`, `dialog`) and all accessible names stay as they
  are.
- The publish dialog stays a sibling of both columns.

### `packages/template-authoring/src/styles.css`

- `.fta-authoring`: `display: grid; grid-template-columns: minmax(16rem, 20rem) minmax(0, 1fr); gap: 1.25rem; align-items: stretch; min-height: 0; height: 100%; max-width: none;` (remove the `60rem` cap; the host page decides width).
- `.fta-rail`: flex column, `gap: 1rem`, `min-height: 0`, `overflow-y: auto`, small end padding so focus rings are not clipped.
- `.fta-editor-pane`: flex column, `min-height: 0`, `gap: 0.25rem`.
- `.fta-editor`: `height: auto; flex: 1 1 auto; min-height: 10rem;` so it fills
  the pane; the wrapper keeps `overflow: hidden` and the CodeMirror scroller
  keeps scrolling.
- `.fta-field > select` and buttons stretch to the rail width; `.fta-actions`
  becomes a two-column grid with Validate/Publish full-width-first order and
  Convert/Back below.
- `.fta-header h1` / tagline get the small spacing its new home needs.
- `@media (max-width: 60rem)`: one column; the page scrolls; `.fta-editor`
  gets a `60vh` height; the rail is not independently scrollable.
- Keep all existing component styles (buttons, errors, published banner,
  preview, dialog) unchanged.

### `apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.tsx` and app CSS

- `main` className becomes `page page-authoring`.
- `.page-authoring` in `apps/flowdoc-app/web/src/styles.css`:
  - `flex: 1 1 0px; min-height: 0; display: flex; flex-direction: column;`
  - `max-width: 1400px; padding-bottom: 24px;`
  - `> .fta-authoring { flex: 1; min-height: 0; }`
  The existing `.app-shell` is `min-height: 100vh; display: flex;
  flex-direction: column`, so the page takes exactly the height left below
  the header. Because the shell's height is only a `min-height`, plain
  `flex: 1` uses a percentage basis, which falls back to the page's content
  size against the shell's indeterminate height — the editor's content
  would size the shell and the document would scroll — so the basis must be
  a definite `0px`.
- `@media (max-width: 60rem)`: `.page-authoring { flex: none; }` so
  the stacked layout can grow.

### Tests and docs

- `apps/flowdoc-app/web/src/pages/TemplateAuthoringPage.test.tsx`: expect
  `page page-authoring`.
- `packages/template-authoring/src/TemplateAuthoring.test.tsx`: unchanged
  behavioral tests; add no layout assertions beyond what already exists
  (the textarea double is layout-agnostic).
- README: note the page fills its host height and exposes a `.fta-authoring`
  two-column layout that stacks under ~60rem; hosts should give it a
  definite height for the full-height behavior.

## What is left to the builder

- Exact rail width, gap values, and button grid arrangement within the
  ranges above.
- Whether the character/advisory hint sits directly under the editor or is
  right-aligned inside the pane header.

## Verification

- `npm test -w flowdoc-template-authoring`, typecheck, build.
- `npm test -w @flowdoc/app-web`, typecheck, `npm run app:build`.
- Browser check of `/templates/new` at 1440×900 (editor fills, rail
  scrolls, no page scroll) and at ~900px wide (single column, page scrolls),
  plus validate/convert/publish still working.
