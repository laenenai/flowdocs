# CodeMirror YAML Editor with Schema-Aware Assistance — Design

Date: 2026-12-09
Status: awaiting approval
Supersedes: the plain-textarea editor and the "no code-editor package in the
browser bundle" non-goal in `2026-12-09-template-authoring-design.md`

## Intent

The template source editor is a plain `<textarea>`. Authors write YAML by hand,
so they get no syntax highlighting, no line numbers, no search or folding, and
no help with the manifest shape. The goal is a proper code-editing surface in the
published `flowdoc-template-authoring` component, with YAML/JSON highlighting,
standard editor affordances, and schema-aware completion and inline checks.

The server remains the validation and publish authority. Editor assistance is
advisory.

## Decisions already made with the user

- Editor: **CodeMirror 6** (chosen over Monaco, a lightweight highlighted
  textarea, and an optional adapter package).
- Assistance: **schema-aware autocomplete and inline errors**.
- Schema source: **a package-local JSON Schema** driving a CodeMirror JSON-Schema
  extension (chosen over a completion descriptor plus server diagnostics, and
  over a server-provided assist endpoint).

## Goals

- Replace the authoring textarea with a CodeMirror 6 editor that keeps the
  source as a controlled string and leaves validate/convert/load/publish logic
  unchanged.
- Provide YAML and JSON syntax highlighting, line numbers, active-line and
  selection matching, bracket matching, folding, search, undo/redo, and
  keyboard support.
- Provide schema-aware completion, inline diagnostics, and hover for both YAML
  and JSON, driven by a package-local JSON Schema for template manifests.
- Keep the editor accessible: a labelled textbox, no keyboard trap, and a
  documented keyboard model.
- Keep the editor off the apps' critical path with route-level lazy loading.
- Measure and document the bundle impact; no surprise regression to the embedded
  Go showcase.

## Non-goals

- Replacing server validation or letting client diagnostics gate Publish. Publish
  still requires a successful server validation of the exact current source.
- Schema-aware editing for host-backed section types. The generic authoring
  surface still uses the deny-all host registry.
- Collaborative editing, comments, or multi-cursor collaboration.
- Server/API/OpenAPI/migration/Go changes.
- Monaco.
- A visual form builder.

## Anti-goals

- Treating client JSON-Schema lint as the authority or as a publish gate.
- Shipping an editor that traps keyboard focus (Tab must keep moving focus).
- Letting the editor duplicate the authoring state machine or bypass the
  existing generation checks.
- A schema that rejects valid server input and produces false inline errors.
- Silently growing every page's bundle with the editor.

## Constraints found in the current code

- `TemplateAuthoring.tsx` holds `source` as a string, renders a `<textarea>`
  labelled `Manifest source`, and invalidates validation on every edit.
- The authoring tests use `getByLabelText('Manifest source')` and
  `fireEvent.change`; they are DOM-light and will need an editor test double.
- `flowdoc-template-authoring` currently has zero runtime dependencies, 40 KB of
  JS, and `tsup` externalizes `react`. This design reverses the zero-dependency
  promise and must update the README, the package contract, and the release
  checks.
- Both apps consume the built package; the Go showcase embeds the Vite output
  (~1.1 MB JS today). Split chunks must be served by the embedded asset handler.
- The server's accepted input differs from its normalized TypeScript types:
  - schemas 1/2 allow `defaultLocale` to be omitted (defaults to `en`);
  - schema 1/2 ACL input accepts the `edit` capability and normalizes it to
    `write`;
  - schema 3 requires `defaultLocale` to be exactly `en` or `ar`.
  A JSON Schema generated from the normalized types would therefore emit false
  errors for valid input.
- The server rejects unknown fields, non-string version values, aliases, custom
  tags, and non-string mapping keys. The editor schema should mirror the
  structural rules it can, while the server keeps the semantic authority.

## Approaches considered

### Editor

1. **CodeMirror 6 (chosen).** Modular, tree-shakable, mobile-capable, strong
   React fit, no web workers. Fits an embedded component.
2. Monaco + `monaco-yaml`. VS Code-grade YAML and schema support, but
   multi-megabyte, worker/CSS-heavy, and explicitly unsupported on mobile.
   Too heavy for the embedded Go showcase.
3. Lightweight highlighted textarea (`react-simple-code-editor` + Prism). Tiny
   and accessible, but no line numbers, search, folding, or real code-editor
   affordances.
4. Optional editor adapter package. Keeps the core dependency-free but splits
   the product into two packages and does not make the published component
   "proper" out of the box.

### Schema-aware assistance

1. **JSON Schema-driven (chosen).** A package-local JSON Schema plus
   `@valtown/codemirror-json-schema` for both `@codemirror/lang-yaml` and
   `@codemirror/lang-json`. Full completion, inline diagnostics, and hover with
   the least custom code.
2. Completion descriptor plus authoritative server diagnostics. Avoids
   duplicated error rules but requires a custom completion engine and
   path-to-range mapping, adds latency and validation traffic, and surfaces only
   the server's first error.
3. Server-provided schema/assist endpoint. One source of truth, but new API,
   auth, OpenAPI, and a server-side completion engine: the largest scope.

### Schema source

1. **A hand-written source schema (chosen).** Describes the authoring input,
   including the input/normalized differences above. Curated, advisory, and
   tested against representative valid and invalid sources.
2. Generate from the server's normalized TypeScript types with
   `ts-json-schema-generator`. The generator works, but the normalized types
   reject valid input (omitted `defaultLocale`, `edit`) and would produce false
   diagnostics; patching the generated output is still a maintained overlay.
3. Export a schema from the server. The parser is imperative and has no schema
   artifact; this becomes a server feature and a larger project.

## Architecture

### Package surface

No public API change: `TemplateAuthoring` keeps its props. The editor is an
internal module.

New files in `packages/template-authoring/src`:

- `SourceEditor.tsx` — the CodeMirror React wrapper.
- `SourceEditor.test-double` is not shipped; tests mock the module instead.
- `manifest-schema.ts` — the curated JSON Schema (typed as `JSONSchema7`).
- `manifest-schema.test.ts` — AJV-based valid/invalid fixture tests.

Changed files:

- `TemplateAuthoring.tsx` — render `SourceEditor` instead of the textarea; adapt
  the source change handler to `(value: string) => void`; keep the label, hint,
  character count, and 256 KiB copy.
- `styles.css` — editor wrapper/layout/focus/token styling; remove the unused
  `.fta-source` textarea rules.
- `package.json` / `package-lock.json` — runtime dependencies and the dev-only
  `ajv` + `json-schema` types.
- `tsup.config.ts` — externalize the new runtime dependencies so `dist` imports
  them instead of bundling duplicate copies.
- `README.md` — editor features, keyboard model, schema-advisory boundary,
  dependency/bundle note, and lazy-loading guidance.
- The original design doc — replace the textarea description and the code-editor
  non-goal with a pointer to this design.

### Dependencies

Runtime dependencies of `flowdoc-template-authoring`:

- `@codemirror/state`, `@codemirror/view`, `@codemirror/language`,
  `@codemirror/commands`, `@codemirror/search`, `@codemirror/autocomplete`,
  `@codemirror/lint`, `@codemirror/lang-yaml`, `@codemirror/lang-json`
- `@lezer/common`, `@lezer/highlight`
- `@valtown/codemirror-json-schema` (use its `./yaml` subpath for YAML and its
  root `jsonSchema` for JSON)

The schema library brings `yaml`, `json-schema`, `json-schema-library`,
`best-effort-json-parser`, and `loglevel`. React stays a peer dependency.

Dev-only: `ajv` and `json-schema` types for schema tests.

This is a deliberate reversal of the zero-runtime-dependency promise. The
published package README and release checks must say so, and the tarball must
include the runtime dependencies in `package.json` (not bundled into `dist`).

### `SourceEditor` contract

```ts
type SourceEditorProps = {
  value: string;
  format: TemplateSourceFormat;
  onChange: (value: string) => void;
  schema: JSONSchema7;
  labelId: string;
  hintId: string;
};
```

Behavior:

- Create one `EditorView` on mount and destroy it on unmount.
- A `Compartment` holds the language + schema extensions. Switching `format`
  reconfigures YAML ↔ JSON without recreating the view or losing the document.
- External `value` changes (load, convert, reset) replace the document only when
  it differs from the editor document. The replacement is not added to undo
  history, leaves the selection at the document start, and is guarded so the
  update listener does not echo it back as an author edit (which would invalidate
  an in-flight conversion validation).
- The update listener calls `onChange` only for document changes; the parent
  keeps its existing invalidate/generation behavior.
- The editor stays editable while validating/loading/publishing; editing still
  invalidates pending results exactly as the textarea did.
- The character count and 256 KiB hint stay outside the editor.

### Editor extensions and features

- Line numbers and a fold gutter; active-line and selection-match highlighting.
- Bracket matching, close brackets, auto-indent on input.
- History (undo/redo), search (Ctrl/Cmd+F), default keymaps, completion keymap,
  and lint keymap.
- Two-space tab size and indent unit, line wrapping.
- YAML: `yaml()` plus `yamlSchema(schema)` from
  `@valtown/codemirror-json-schema/yaml` (language, schema linter, completion,
  hover).
- JSON: `json()` plus `jsonSchema(schema)` from the package root.
- Lint delay ~750 ms. Inline diagnostics are advisory; Publish still requires
  the explicit server Validate.
- Schema assistance is disabled when the source exceeds 128 KiB: syntax
  highlighting and editing stay on, but completion/lint/hover are dropped and a
  short hint says inline checks are off for large sources. The 256 KiB hard cap
  is unchanged.

### Accessibility

- Keep a visible label (`Manifest source`) with an id; set
  `aria-labelledby` on the editor content. Set `aria-describedby` to the hint
  and character-count element.
- The content DOM is a multiline textbox with `aria-multiline="true"`,
  `spellcheck="false"`, `autocapitalize="off"`.
- **Do not bind Tab to indentation.** Tab moves focus out of the editor, avoiding
  a keyboard trap. Indentation comes from auto-indent on Enter and typed spaces.
  Completion is Ctrl/Cmd+Space; Escape closes it. The README documents this.
- Focus-visible styling on the editor wrapper matches the app's focus ring.

### Styling

- `EditorView.theme` for editor typography, token colors, gutters, selection,
  active line, and the lint gutter; `syntaxHighlighting(defaultHighlightStyle)`
  as the base.
- The wrapper gets a border/radius/min-height/max-height with internal
  scrolling, consistent with the app's inputs. No CSS is exported for CodeMirror
  itself (CodeMirror injects its own styles).

## Manifest source schema

A hand-written draft-07 JSON Schema in `manifest-schema.ts`, curated for the
**authoring input**:

- One `oneOf` branch per schema, discriminated by `schema: 1 | 2 | 3` (and
  `kind: 'tree'` for schema 3).
- Schema 1: required `id`, `version`, `label`, `approval`, `blocks`, `checks`;
  `defaultLocale` optional; `instructions` optional.
- Schema 2: required `id`, `version`, `label`, `workflow`, `sections`, `blocks`,
  `checks`; `defaultLocale` optional; `acl` optional.
- Schema 3: required `kind`, `id`, `version`, `defaultLocale` (`en`/`ar`),
  `label`, `acl`, `authoring`, `sectionTypes`, `tree`; `instructions` and
  `legacyMigration` optional.
- Enums: block types, check kinds, severities, approval mode/role, tree
  capabilities (including `manage_tree`), schema 1/2 capabilities (including
  input `edit`), presence/removal/addChildren/initial values, content kinds, and
  localized locale keys.
- Recursive `tree.root`/`children` definitions; `sectionTypes` and ACL role keys
  are arbitrary strings; host `hostConfig` is an open object.
- `additionalProperties: false` on fixed-shape objects; open objects where the
  server allows arbitrary keys.

Boundaries and drift control:

- The schema is advisory. It does not enforce uniqueness, cross-references,
  SemVer syntax, table column/row consistency, policy reachability, or host
  registry rules; the server does.
- A comment in the schema and the README points maintainers at the server field
  sets (`validate.ts` `ROOT_FIELDS`/`SCHEMA2_ROOT_FIELDS`/`BLOCK_FIELDS`, and
  `tree-manifest.ts` field sets).
- Tests validate representative valid sources for all three schemas and a set of
  invalid sources (unknown field, wrong enum, missing required, numeric
  `version`). The fixtures are copied from the documented examples so the suite
  is independent of server test internals.
- The UI keeps a short "Inline suggestions and checks are advisory; Validate is
  authoritative." note near the editor.

## App integration

- Lazy-load the authoring page in both apps (`React.lazy` + a `Suspense`
  fallback) so CodeMirror and the schema library stay in a route chunk. The
  existing page modules and props do not change.
- Verify the Go embedded build serves the split chunk: `npm run app:build`, then
  the Playwright showcase proof navigates to `/templates/new` through the real
  BFF.
- If lazy loading were to fail in the embedded server, the fallback is to accept
  the bundle growth and document it; the design prefers the split.

## Testing

- **Authoring logic:** keep `TemplateAuthoring.test.tsx` on a module-level mock
  of `./SourceEditor.js` that renders a labelled `<textarea>` with the same
  `value`/`onChange`/`format` contract. Existing load/convert/validate/publish
  tests stay meaningful and selectors stay stable.
- **Schema:** AJV-based tests for the curated valid/invalid fixtures; a test for
  the 128 KiB assistance cutoff.
- **`SourceEditor` real integration:** the showcase Playwright proof is the
  browser test:
  - the editor renders as a textbox named `Manifest source`;
  - typing replaces the source and the validate/publish flow still works;
  - Ctrl/Cmd+Space opens a completion list with manifest keys;
  - switching Format to JSON re-highlights without losing the document.
  A lint-squiggle assertion is optional and must be non-flaky (wait for the
  gutter marker after the 750 ms lint delay); the schema unit tests carry the
  correctness load.
- **Apps:** sandbox and showcase vitest suites, typechecks, `app:build`, and the
  Go tests.
- **Packaging:** `npm pack --dry-run` (no `src`/tests; runtime deps declared),
  and the clean-app install/typecheck check with the new dependency graph.
- **Bundle:** record the authoring chunk size before/after and confirm the main
  app chunk does not include CodeMirror.

## Performance and bundle

- Route-level splitting keeps the main bundle unchanged; the authoring chunk
  grows by the editor plus schema library (estimate ~80–130 KB gzip; measure).
- Schema assistance is skipped above 128 KiB of source; the editor remains
  responsive on the 256 KiB hard cap.
- The lint delay is ~750 ms and only runs on document changes.

## Release and docs

- Keep the package at `0.1.0` (unpublished). If it had been released, this would
  be a minor bump for the new runtime dependencies and features.
- Update the package README: editor features, keyboard model, advisory schema,
  the end of the zero-runtime-dependency promise, and lazy-loading guidance.
- Update the original design doc's editor description and non-goal; point to
  this design.
- Release runbook: the clean-app check installs the tarball and its runtime
  dependencies; no `npm publish` in this work.

## Risks

| Risk | Mitigation |
| --- | --- |
| Bundle growth in the embedded Go app | Route-level lazy loading; measure the chunk; e2e the embedded build |
| Schema drift / false inline errors | Curated input schema, AJV fixtures, advisory copy, maintainer pointer to server field sets |
| jsdom cannot drive CodeMirror | Test double for authoring logic; Playwright for the real editor |
| Controlled value/selection bugs | Equality guard, no-history external replacement, e2e typing/load/convert |
| Keyboard trap / accessibility regression | No Tab indentation binding; labelled textbox; keyboard e2e |
| Dependency/peer conflicts | Declare runtime deps, externalize in tsup, lockfile, clean-app install check |
| CodeMirror performance on 256 KiB | 128 KiB assistance cutoff; lint delay; editor remains plain-text capable |
| Library maturity (`@valtown` fork) | Pin `^1.0.0`, cover with tests; fallback is a custom completion source or the upstream fork |

## Rollout sequence

1. Add dependencies, the `SourceEditor` wrapper, theme/styles, and the test
   double plumbing.
2. Add the source JSON Schema and its tests; wire `yamlSchema`/`jsonSchema` into
   the editor with the size cutoff.
3. Replace the textarea in `TemplateAuthoring`, update the authoring tests, and
   update the docs.
4. Lazy-load both apps' authoring routes and update the Playwright proof.
5. Full verification, pack/clean-app, bundle measurements, then PR and merge.
