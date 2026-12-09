# Authoring IntelliSense completeness — design

## Intent

The authoring editor already offers root-field completion and advisory
diagnostics, but it stops there: nested keys (`label:` → `en`, `blocks:` →
item fields), enum values (`type:` → block types), docs, and gutter markers
are missing. A person writing a template still has to remember the shape
below the root and the allowed values. Close that gap in the existing
CodeMirror editor rather than replacing it.

Verified in the running app before this design:

- root prefixes complete (`s` → `schema`, `i` → `id`/`instructions`);
- `kind: t` → `tree`;
- `nope: true` shows a squiggle and hovering it explains the error;
- nested keys, array-item fields, enum values, completion docs, and gutter
  markers do **not** work. `@valtown/codemirror-json-schema`'s YAML
  completion gives up at nested/sequence contexts and on a blank line.

## Goals

- Key completion at any block-map depth, including sequence items: `label:`
  → `en`/`ar`, `sectionTypes.overview.blocks: -` →
  `key`/`type`/`label`/…, `sectionTypes.overview.checks: -` → check fields,
  `tree.root:` → placement fields, and so on.
- Value completion for `const`/`enum` properties: `defaultLocale:` →
  `en`/`ar`, `type:` → block types, `content.kind:` → `document`/`host`,
  capability names, severities, and policy values.
- Descriptions in the completion panel and on hover, by adding
  `description` text to the advisory manifest schema.
- Error/warning markers in the gutter as well as squiggles.
- Ctrl/Cmd+Space works on a blank nested line (not only after a prefix).
- No new dependencies; CodeMirror stays lazy-loaded; the server remains the
  validation and publish authority.

## Non-goals

- Monaco or a YAML language server.
- Full YAML completeness (anchors, aliases, merge keys, multi-document,
  complex flow mappings beyond simple arrays/objects).
- Semantic features such as go-to-definition, rename, or signature help.
- Snippets/starter templates (possible follow-up).
- Completion inside quoted or flow-style values beyond simple enum matching;
  the existing library behavior stays for JSON.

## Approach chosen

**A small YAML-aware completion source, composed with the library's linter
and hover.** Rejected alternatives:

- **Monaco + `monaco-yaml`**: closest to VS Code, but a 1–2 MB+ lazy chunk,
  a different editor surface, and re-doing the accessibility/keyboard work.
- **Patch the library**: its YAML completion fails exactly at the nested
  contexts we need; we would be fighting its parser and release cadence.
- **Descriptions only**: cheap, but leaves the main gap (nested completion).

The source is deterministic and testable without a browser: it derives the
document path from the raw text, resolves the advisory schema, and returns
CodeMirror completion options. The library keeps doing what it does well
(draft-07 validation and hover) through its exported pieces:
`yamlSchemaLinter()`, `yamlSchemaHover()`, `stateExtensions(schema)`, and
`handleRefresh`.

## How it is built

### `packages/template-authoring/src/yaml-context.ts` (new)

Pure helpers, no CodeMirror imports beyond the document text:

- `readYamlPath(text: string, pos: number): {path: Array<string | '[]'>; mode: 'key' | 'value'; key: string | null; indent: number; siblingKeys: string[]; onSequenceItem: boolean}`.
  Scan the lines above the cursor, maintaining a stack of mapping entries
  and sequence items by indentation. A `- ` line pushes a sequence context;
  inline keys after the dash belong to the item object, not the path.
  Blank and comment lines are skipped. `mode` is `value` when the current
  line already has a `key:` before the cursor, otherwise `key`. `siblingKeys`
  are the keys already present in the current mapping (to filter options).
- `resolveSchemaNode(schema, context): Record<string, unknown> | null`.
  Resolve local `$ref` (`#/definitions/...`), `items` for `'[]'`, append
  `'[]'` for `onSequenceItem`, and merge `oneOf`/`anyOf` branches
  (`localizedText` → `en`/`ar`; `content` → document and host fields).
- `schemaOptions(node, context)` → `{label, type, detail, info}[]`:
  key mode lists `properties`; value mode lists `const`/`enum` (following
  `$ref`/`oneOf`); descriptions become `info`.

### `packages/template-authoring/src/yaml-completion.ts` (new)

- `yamlManifestCompletion(schema): CompletionSource`.
- Compute `from` as the start of the current `[A-Za-z0-9_-]` token.
- Return `null` when the path resolves to nothing; otherwise
  `{from, options, validFor: /^[\w-]*$/}`.
- Free-form maps (`sectionTypes`, `acl` overrides, `hostConfig`) have no
  named keys: return `null` there instead of inventing options.

### `SourceEditor.tsx`

- YAML with assistance becomes a manual composition instead of the bundled
  `yamlSchema`:

  ```ts
  yaml(),
  linter(yamlSchemaLinter(), {needsRefresh: handleRefresh}),
  yamlLanguage.data.of({autocomplete: yamlManifestCompletion(schema)}),
  hoverTooltip(yamlSchemaHover()),
  stateExtensions(schema as unknown as JSONSchema7),
  ```

  JSON keeps `jsonSchema(schema)` as-is.
- Add `lintGutter()` to the base extensions.
- No change to the controlled-value, echo guard, or assist-cutoff behavior.

### `manifest-schema.ts`

Add a short `description` (one or two sentences) to every named property:
root fields (`schema`, `kind`, `id`, `version`, `defaultLocale`, `label`,
`instructions`, `acl`, `authoring`, `workflow`, `sectionTypes`, `tree`), ACL
roles/capabilities, blocks and their sub-objects, checks, tree policy
(`presence`, `removal`, `addChildren`, `minChildren`, `maxChildren`,
`renamable`, `movable`), section types, placements, content
(`kind`, `template`, `hostType`, `hostConfig`, `hostRoleExpectations`), and
`legacyMigration`. Descriptions are advisory text only; no validation
semantics change.

### `styles.css`

Style the lint gutter and completion/hover info to match the app: gutter
marker colors (error/warning), `.cm-tooltip-autocomplete` and
`.cm-completionInfo` font sizing, and max width so long descriptions wrap in
the editor pane.

### Tests and docs

- `yaml-context.test.ts`: path/mode cases for root, nested map, sequence
  item, nested sequence item, comments/blank lines, partially typed keys,
  and flow arrays; `$ref`, `items`, and nested `oneOf` resolution.
- `yaml-completion.test.ts`: build an `EditorState` with `yaml()`, call the
  source through `CompletionContext` at several positions, assert labels,
  `info`, filtering of used keys, and value options; assert descriptions
  survive onto options.
- `manifest-schema.test.ts`: keep the AJV fixtures; add a check that the
  documented key properties carry descriptions (no validation change).
- Browser proof on the running stack: nested key popup, Ctrl+Space on a
  blank nested line, `type:` enum popup, gutter marker for an unknown field,
  hover description.
- README editor section: nested completion, docs, gutter, and the note that
  assistance stays advisory.

## Constraints

- No new runtime dependencies; package version stays `0.1.0`.
- Schema diagnostics remain advisory; Publish still requires server
  validation.
- The 128 KiB assist cutoff and 256 KiB source cap are unchanged.
- Accessible names, roles, keyboard behavior (Tab out, Ctrl/Cmd+Space),
  controlled-value sync, and the rail layout are unchanged.
- The completion source must be cheap enough to run on every keystroke for
  sources under the cutoff.

## Verification

- Package tests, typecheck, build; `@flowdoc/app-web` tests/typecheck;
  `npm run app:build` and the `cm-editor` chunk check.
- Real-browser proof of the five behaviors above at 1440×900.
