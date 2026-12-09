# Authoring IntelliSense Completeness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the YAML authoring editor nested key/value completion, field descriptions, and gutter diagnostics without adding dependencies or changing the server-authority boundary.

**Architecture:** A pure `yaml-context.ts` derives the schema path and key/value mode from the raw block-YAML text; `yaml-completion.ts` turns that into a CodeMirror `CompletionSource`. `SourceEditor` composes the library's existing YAML linter/hover with the new source and adds `lintGutter()`. The advisory schema gains `description` text.

**Tech Stack:** TypeScript, React 18, CodeMirror 6, `@valtown/codemirror-json-schema`, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-09-template-authoring-intellisense-design.md`

## Global Constraints

- No new dependencies; package version stays `0.1.0`; React remains a peer.
- Diagnostics stay advisory. The server remains the validation and publish authority.
- Unchanged: the 128 KiB assist cutoff, the 256 KiB source cap, controlled-value sync and the echo guard, accessible names/roles, Tab-out, Ctrl/Cmd+Space, and the rail + full-height layout.
- JSON editing keeps the bundled `jsonSchema` behavior. The custom source is YAML-only.
- No server/API/OpenAPI/Go changes, no app changes outside the package.
- Keep the completion source synchronous and side-effect free; it runs on every keystroke under the cutoff.

## Review Focus

1. **Wrong-path completions:** on a line inside a sequence item, the parent path must include `[]` and must not include a sibling key; nested sequences (`tree.root.children[]`) resolve through `items` at every level.
2. **Schema drift:** the advisory schema is schema-1 tree-only; completion must not reintroduce retired document-template fields (`approval`, root `blocks`/`sections`), must resolve section-type blocks/checks at depth, and must merge the `content` oneOf (`document` and `host` fields).
3. **No duplicate/used keys:** keys already present in the current mapping are filtered, and the custom source does not coexist with the library's YAML completion (which would output duplicates).
4. **Blank-line trigger:** Ctrl/Cmd+Space on an empty nested line returns keys (not `null`), while a position that resolves to no schema returns `null` rather than an empty result.
5. **Editor invariants:** the composition keeps the linter and hover working, `lintGutter()` shows markers, and no controlled-value/keyboard behavior regresses.

---

### Task 1: YAML path, schema resolution, and options

**Files:**
- Create: `packages/template-authoring/src/yaml-context.ts`
- Create: `packages/template-authoring/src/yaml-context.test.ts`

**Interfaces:**
- Consumes: nothing (pure string/schema helpers).
- Produces:

```ts
export type YamlPathSegment = string | '[]';

export type YamlContext = {
  /** Parent path to the mapping or sequence item containing the cursor. */
  path: YamlPathSegment[];
  mode: 'key' | 'value';
  /** Value-mode property name. */
  key: string | null;
  /** Effective mapping indent (dash + 2 for a sequence item line). */
  indent: number;
  /** Keys already present in the current mapping. */
  siblingKeys: string[];
  /** The cursor line is a `- ` item line (resolution appends `[]`). */
  onSequenceItem: boolean;
};

export type SchemaOption = {
  label: string;
  type: 'property' | 'enum' | 'value';
  detail?: string;
  info?: string;
};

export function readYamlPath(text: string, pos: number): YamlContext;
export function resolveSchemaNode(
  schema: Record<string, unknown>,
  context: YamlContext,
): Record<string, unknown> | null;
export function schemaOptions(
  node: Record<string, unknown> | null,
  context: YamlContext,
): SchemaOption[];
```

- [ ] **Step 1: Write the failing context tests**

Create `yaml-context.test.ts`. Use a marker helper:

```ts
function at(marked: string): {text: string; pos: number} {
  const pos = marked.indexOf('|');
  if (pos < 0) throw new Error('missing cursor marker');
  return {text: marked.slice(0, pos) + marked.slice(pos + 1), pos};
}
```

Add these cases (each asserts `path`, `mode`, `key`, `indent`, and `onSequenceItem` where relevant):

```ts
it('reads the root key position', () => {
  const {text, pos} = at('schema: 1\n|');
  expect(readYamlPath(text, pos)).toMatchObject({
    path: [], mode: 'key', indent: 0, onSequenceItem: false,
  });
});

it('reads a nested mapping key position', () => {
  const {text, pos} = at('schema: 1\nlabel:\n  |');
  expect(readYamlPath(text, pos)).toMatchObject({path: ['label'], mode: 'key', indent: 2});
});

it('reads a nested value position', () => {
  const {text, pos} = at('schema: 1\nlabel:\n  en: |');
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['label'], mode: 'value', key: 'en', indent: 2,
  });
});

it('treats a blank item line as opening the item object', () => {
  const {text, pos} = at('schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - |');
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['sectionTypes', 'overview', 'blocks'],
    mode: 'key',
    indent: 8,
    onSequenceItem: true,
  });
});

it('reads an item field and its siblings', () => {
  const {text, pos} = at(
    'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        |',
  );
  const context = readYamlPath(text, pos);
  expect(context).toMatchObject({
    path: ['sectionTypes', 'overview', 'blocks', '[]'],
    mode: 'key',
    indent: 8,
  });
  expect(context.siblingKeys).toEqual(['key']);
});

it('reads an item value position', () => {
  const {text, pos} = at(
    'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        type: |',
  );
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['sectionTypes', 'overview', 'blocks', '[]'],
    mode: 'value',
    key: 'type',
    indent: 8,
  });
});

it('reads a nested placement path', () => {
  const {text, pos} = at('schema: 1\ntree:\n  root:\n    key: root\n    |');
  expect(readYamlPath(text, pos)).toMatchObject({path: ['tree', 'root'], mode: 'key', indent: 4});
});

it('reads a nested sequence item path', () => {
  const {text, pos} = at(
    'schema: 1\ntree:\n  root:\n    children:\n      - key: a\n        |',
  );
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['tree', 'root', 'children', '[]'], mode: 'key', indent: 8,
  });
});

it('ignores blank lines and comments', () => {
  const {text, pos} = at('schema: 1\n\n# note\nlabel:\n  |');
  expect(readYamlPath(text, pos)).toMatchObject({path: ['label'], mode: 'key'});
});

it('reads a flow-array value position', () => {
  const {text, pos} = at('schema: 1\nacl:\n  owner:\n    capabilities: [read, |');
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['acl', 'owner'], mode: 'value', key: 'capabilities',
  });
});
```

Add resolution/option tests using the real schema:

```ts
import {manifestSchema} from './manifest-schema.js';

function contextFor(marked: string): YamlContext {
  const {text, pos} = at(marked);
  return readYamlPath(text, pos);
}

it('offers the schema-1 tree root fields', () => {
  const context = contextFor('schema: 1\n|');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  const labels = options.map((option) => option.label);
  expect(labels).toEqual(
    expect.arrayContaining(['kind', 'id', 'version', 'acl', 'tree', 'sectionTypes']),
  );
  expect(labels).not.toContain('approval');
  expect(labels).not.toContain('sections');
});

it('resolves $ref keys for localized text', () => {
  const context = contextFor('schema: 1\nlabel:\n  |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(['en', 'ar']);
});

it('resolves array item keys', () => {
  const context = contextFor('schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['key', 'type', 'label']),
  );
});

it('offers enum values for a block type', () => {
  const context = contextFor(
    'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        type: |',
  );
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['heading', 'paragraph', 'table']),
  );
});

it('merges the content oneOf branches', () => {
  const context = contextFor('schema: 1\nsectionTypes:\n  overview:\n    content:\n      |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['kind', 'hostType', 'hostConfig']),
  );
});

it('resolves placement keys', () => {
  const context = contextFor('schema: 1\ntree:\n  root:\n    |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['key', 'type', 'label', 'authoring', 'children']),
  );
});

it('offers check fields and check kinds', () => {
  const fields = contextFor('schema: 1\nsectionTypes:\n  overview:\n    checks:\n      - |');
  expect(schemaOptions(resolveSchemaNode(manifestSchema, fields), fields).map((o) => o.label)).toEqual(
    expect.arrayContaining(['id', 'kind', 'block', 'message']),
  );
  const kinds = contextFor(
    'schema: 1\nsectionTypes:\n  overview:\n    checks:\n      - kind: |',
  );
  expect(schemaOptions(resolveSchemaNode(manifestSchema, kinds), kinds).map((o) => o.label)).toEqual(
    expect.arrayContaining(['block_present', 'table_min_rows']),
  );
});

it('filters keys already used in the mapping', () => {
  const context = contextFor('schema: 1\nid: x\n|');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).not.toContain('id');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w flowdoc-template-authoring -- src/yaml-context.test.ts`

Expected: FAIL — `./yaml-context.js` does not exist.

- [ ] **Step 3: Implement `yaml-context.ts`**

Implement exactly these behaviors:

**`readYamlPath`** — line scan over `text.slice(0, pos)`:

1. Split the prefix into lines; the last line is the cursor line. Compute `indent` as its leading spaces. Let `content` be the text after the indent.
2. If `content === '-'` or starts with `'- '`, set `onSequenceItem = true` and strip the dash and one space.
3. Effective `indent = dash ? indent + 2 : indent`; `mode = 'value'` when `content` contains a mapping colon (a `:` followed by whitespace or end-of-string, outside quotes/brackets), else `'key'`. In value mode, `key` is the text before that colon, trimmed and unquoted; otherwise `null`.
4. Build the ancestor frames from the lines above, skipping blank and `#`-only lines:
   - On a mapping line at indent `i`, first pop frames with `indent >= i`, then push `{indent: i, key}`.
   - On a `- ` line at indent `i`, pop frames with `indent >= i`, push a sequence-item frame (`key: null`, `indent: i`); if the rest of the line has a `key:`, push a mapping frame at `i + 2`.
   - Frames are ordered outermost first.
5. Pop a copy of the frames with `indent >= context indent`; the remaining frames are the ancestors. The path is each map frame's key (and `'[]'` for each sequence-item frame), in order.
6. `siblingKeys`: keys on lines at exactly the effective indent within the same current mapping, scanning backwards until a non-blank line with smaller indent; exclude the cursor line. For a sequence-item line, the effective indent is `dash indent + 2`.

**`resolveSchemaNode`** — resolve `path` from the root, then append `'[]'` when `context.onSequenceItem`:

- Resolve a local `$ref` via `#/definitions/<name>`.
- `'[]'` → `items` (resolve).
- A key → `properties[key]` (resolve).
- When a node has `oneOf`/`anyOf` and no usable `properties`/`items` for the next step, merge the branches: union their `properties`, and take the first branch with `items`.
- In value mode, return the property named `context.key` from the resolved node.

**`schemaOptions`**:

- Key mode: one option per `properties` entry not in `siblingKeys`; `label` = key, `type: 'property'`, `detail` = a short type summary (`string`, `integer`, `boolean`, `object`, `array`, `enum`, or the `$ref` target name), `info` = `description` when present.
- Value mode: collect `const` and `enum` values from the node and its `oneOf`/`anyOf` branches (deduped, stringified); `type: 'enum'`, `info` = the node's `description`.
- Boolean nodes → `true`/`false`. Nodes with no named properties or enumerable values → `[]`.

- [ ] **Step 4: Run the context tests to verify they pass**

Run: `npm test -w flowdoc-template-authoring -- src/yaml-context.test.ts`

Expected: PASS.

- [ ] **Step 5: Typecheck**

Run: `npm run typecheck -w flowdoc-template-authoring`

Expected: exit 0.

- [ ] **Step 6: Commit**

```bash
git add packages/template-authoring/src/yaml-context.ts \
  packages/template-authoring/src/yaml-context.test.ts
git commit -m "feat(template-authoring): resolve YAML paths against the manifest schema"
```

---

### Task 2: Completion source and editor wiring

**Files:**
- Create: `packages/template-authoring/src/yaml-completion.ts`
- Create: `packages/template-authoring/src/yaml-completion.test.ts`
- Modify: `packages/template-authoring/src/SourceEditor.tsx`
- Modify: `packages/template-authoring/src/styles.css`

**Interfaces:**
- Consumes: `readYamlPath`, `resolveSchemaNode`, `schemaOptions` from Task 1.
- Produces: `export function yamlManifestCompletion(schema: Record<string, unknown>): CompletionSource;`

- [ ] **Step 1: Write the failing completion tests**

Create `yaml-completion.test.ts`:

```ts
import {CompletionContext} from '@codemirror/autocomplete';
import {yaml} from '@codemirror/lang-yaml';
import {EditorState} from '@codemirror/state';
import {describe, expect, it} from 'vitest';

import {manifestSchema} from './manifest-schema.js';
import {yamlManifestCompletion} from './yaml-completion.js';

function optionsAt(marked: string, explicit = true) {
  const pos = marked.indexOf('|');
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const state = EditorState.create({doc, extensions: [yaml()]});
  const source = yamlManifestCompletion(manifestSchema);
  const result = source(new CompletionContext(state, pos, explicit));
  return result === null ? null : result.options.map((option) => option.label);
}
```

Cases:

```ts
it('completes nested keys', () => {
  expect(optionsAt('schema: 1\nlabel:\n  |')).toEqual(['en', 'ar']);
});

it('completes sequence-item keys and hides used ones', () => {
  const labels = optionsAt(
    'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        |',
  );
  expect(labels).toEqual(expect.arrayContaining(['type', 'label']));
  expect(labels).not.toContain('key');
});

it('completes enum values', () => {
  expect(
    optionsAt(
      'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        type: |',
    ),
  ).toEqual(expect.arrayContaining(['paragraph', 'table']));
});

it('completes on a blank nested line with Ctrl+Space', () => {
  expect(
    optionsAt('schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - |', true),
  ).toEqual(expect.arrayContaining(['key', 'type']));
});

it('completes root fields', () => {
  expect(optionsAt('schema: 1\n|')).toEqual(
    expect.arrayContaining(['kind', 'acl', 'sectionTypes', 'tree']),
  );
});

it('returns null where no schema applies', () => {
  expect(optionsAt('schema: 1\nnope:\n  |')).toBeNull();
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npm test -w flowdoc-template-authoring -- src/yaml-completion.test.ts`

Expected: FAIL — `./yaml-completion.js` does not exist.

- [ ] **Step 3: Implement `yaml-completion.ts`**

```ts
export function yamlManifestCompletion(
  schema: Record<string, unknown>,
): CompletionSource {
  return (context) => {
    const {state, pos} = context;
    const parsed = readYamlPath(state.doc.toString(), pos);
    const node = resolveSchemaNode(schema, parsed);
    if (node === null) return null;
    const options = schemaOptions(node, parsed);
    if (options.length === 0) return null;
    const prefixStart = scanTokenStart(state.doc.toString(), pos);
    return {
      from: prefixStart,
      options,
      validFor: /^[\w-]*$/,
    };
  };
}
```

- `scanTokenStart` walks backwards over `[A-Za-z0-9_-]` from `pos`.
- Map each `SchemaOption` to a CodeMirror option: `label`, `type` (`property`/`enum`/`value`), `detail`, and `info` (string allowed; no DOM).
- Import `type {CompletionSource} from '@codemirror/autocomplete'`.

- [ ] **Step 4: Run the completion tests**

Run: `npm test -w flowdoc-template-authoring -- src/yaml-completion.test.ts`

Expected: PASS.

- [ ] **Step 5: Wire it into `SourceEditor`**

- Replace the YAML branch of `languageExtensions` when assistance is on with:

```ts
[
  yaml(),
  linter(yamlSchemaLinter(), {needsRefresh: handleRefresh}),
  yamlLanguage.data.of({autocomplete: yamlManifestCompletion(schema)}),
  hoverTooltip(yamlSchemaHover()),
  stateExtensions(schema as unknown as JSONSchema7),
]
```

Imports: `linter` from `@codemirror/lint`; `hoverTooltip` from `@codemirror/view`; `yamlLanguage` from `@codemirror/lang-yaml`; `handleRefresh`, `stateExtensions` from `@valtown/codemirror-json-schema`; `yamlSchemaHover`, `yamlSchemaLinter` from `@valtown/codemirror-json-schema/yaml`. Keep `jsonSchema` for JSON and `yaml()` for the assist-off path.
- Add `lintGutter()` next to `lineNumbers()` in the base extensions.
- Do not add the bundled `yamlSchema` anywhere; it would duplicate completion options.

- [ ] **Step 6: Style the gutter and panels**

In `styles.css`, add under the editor rules:

```css
.fta-editor .cm-lint-marker-error { content: ''; }
.fta-editor .cm-tooltip-autocomplete { font-size: 0.82rem; }
.fta-editor .cm-tooltip-autocomplete ul li[aria-selected] { background: #dbeafe; color: #0f172a; }
.fta-editor .cm-completionInfo { max-width: 28rem; font-size: 0.8rem; }
.fta-editor .cm-tooltip.cm-tooltip-hover { max-width: 30rem; font-size: 0.8rem; }
```

Keep the existing lint-range underline rules.

- [ ] **Step 7: Run the package verification**

```bash
npm test -w flowdoc-template-authoring
npm run typecheck -w flowdoc-template-authoring
npm run build -w flowdoc-template-authoring
```

Expected: all pass; `dist/index.js` still imports CodeMirror externally and the `.d.ts` has no `json-schema` import.

- [ ] **Step 8: Commit**

```bash
git add packages/template-authoring/src/yaml-completion.ts \
  packages/template-authoring/src/yaml-completion.test.ts \
  packages/template-authoring/src/SourceEditor.tsx \
  packages/template-authoring/src/styles.css
git commit -m "feat(template-authoring): add nested YAML completion and lint markers"
```

---

### Task 3: Schema descriptions, docs, and browser proof

**Files:**
- Modify: `packages/template-authoring/src/manifest-schema.ts`
- Modify: `packages/template-authoring/src/manifest-schema.test.ts`
- Modify: `packages/template-authoring/README.md`

**Interfaces:**
- Consumes: the completion source and hover from Task 2 (descriptions surface through them).
- Produces: no API change.

- [ ] **Step 1: Write the failing documentation test**

In `manifest-schema.test.ts`, add:

```ts
it('documents the fields people author most', () => {
  const root = manifestSchema as {
    properties?: Record<string, {description?: string}>;
    definitions?: Record<string, {properties?: Record<string, {description?: string}>}>;
  };
  const described = (node?: {description?: string}) =>
    typeof node?.description === 'string' && node.description.length > 0;
  expect(described(root.properties?.id)).toBe(true);
  expect(described(root.properties?.version)).toBe(true);
  expect(described(root.properties?.label)).toBe(true);
  expect(described(root.properties?.sectionTypes)).toBe(true);
  expect(described(root.properties?.tree)).toBe(true);
  expect(described(root.definitions?.block?.properties?.type)).toBe(true);
  expect(described(root.definitions?.check?.properties?.kind)).toBe(true);
  expect(described(root.definitions?.placement?.properties?.children)).toBe(true);
});
```

Adjust the definition names to the actual keys in `manifest-schema.ts` if they differ; do not weaken the assertions.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc-template-authoring -- src/manifest-schema.test.ts`

Expected: FAIL — descriptions are absent.

- [ ] **Step 3: Add descriptions**

Add a concise `description` to every named property and definition in the advisory schema, covering at least: `schema`, `kind`, `id`, `version`, `defaultLocale`, `label`, `instructions`, `acl` and its capability arrays, `authoring`, `workflow`, `sectionTypes`, `tree`, block fields (`key`, `type`, `level`, `required`, `instructions`, `initialText`, `initialItems`, `table` and its `columns`/`initialRows`, `readonly`), check fields, policy fields (`presence`, `removal`, `addChildren`, `minChildren`, `maxChildren`, `renamable`, `movable`), section-type fields (`label`, `instructions`, `content`, `hostTypes`, `authoring`, `acl`, `blocks`, `checks`, `lockOverrideRoles`, `review`), placements, content (`kind`, `hostType`, `hostConfig`, `hostRoleExpectations`), and `legacyMigration`.

Descriptions must explain what the field does, not restate its name. Example:

```ts
version: {
  type: 'string',
  pattern: '^\\d+\\.\\d+\\.\\d+$',
  description: 'Semantic version of the published template, for example 1.4.0.',
},
```

No validation keyword changes.

- [ ] **Step 4: Run the schema and package tests**

Run:

```bash
npm test -w flowdoc-template-authoring
npm run typecheck -w flowdoc-template-authoring
npm run build -w flowdoc-template-authoring
```

Expected: all pass.

- [ ] **Step 5: Update the package README**

In the editor section, state that completion now covers nested keys and enum values in YAML, that field descriptions appear in the completion panel and on hover, and that advisory errors also appear as gutter markers. Keep the advisory/server-authority wording and the cutoff note.

- [ ] **Step 6: Browser proof**

The stack is running (`npm run app:dev`, http://localhost:5173, `demo@flowdoc.local` / `flowdoc-demo`). With a one-off Playwright script (do not commit), sign in via `scripts/app-browser.mjs`, open `/templates/new`, then verify at 1440×900:

- Type `schema: 1\nlabel:\n  ` and `e` → the popup lists `en` and `ar`.
- Type `schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - ` and `t` → the popup lists `type`; pick it and type `p` → block-type values appear.
- On a blank nested line, Ctrl+Space lists keys.
- Type `nope: true` → `.cm-lint-marker-error` gutter markers and squiggles appear; hovering the squiggle shows the message.
- Hover the `version` key → the tooltip includes its description.
- Confirm the root does not offer retired document-template fields (`approval`, `sections`, root `blocks`), and that `content:` offers both `kind` and the host fields.
- Validate a small manifest → still valid; Publish button enables as before.

Capture the observed labels/text in the report. If the stack is unavailable, report the blocker; do not claim the proof.

- [ ] **Step 7: App verification and commit**

```bash
npm test -w @flowdoc/app-web
npm run typecheck -w @flowdoc/app-web
npm run app:build
grep -rl "cm-editor" apps/flowdoc-app/web/dist/assets/*.js
```

Expected: tests/typecheck/build pass; `cm-editor` only in `TemplateAuthoringPage-*.js`.

```bash
git add packages/template-authoring/src/manifest-schema.ts \
  packages/template-authoring/src/manifest-schema.test.ts \
  packages/template-authoring/README.md
git commit -m "docs(template-authoring): describe manifest fields for editor assistance"
```
