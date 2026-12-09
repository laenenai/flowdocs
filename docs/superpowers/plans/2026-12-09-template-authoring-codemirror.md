# CodeMirror YAML Editor with Schema Assistance — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the template authoring textarea with a CodeMirror 6 editor that has YAML/JSON highlighting, standard editor affordances, and advisory JSON-Schema-driven completion and inline checks.

**Architecture:** A new internal `SourceEditor` React wrapper owns one CodeMirror `EditorView`; a `Compartment` swaps the YAML/JSON language plus schema extensions when the format changes; the parent keeps `source` as a controlled string. A curated draft-07 source schema drives `@valtown/codemirror-json-schema` for completion, lint, and hover; the server remains the validation authority. Both apps lazy-load the authoring route so the editor stays out of the main bundle.

**Tech Stack:** TypeScript, React 18, CodeMirror 6, `@valtown/codemirror-json-schema`, AJV (tests), Vitest, Playwright, tsup, Vite.

**Spec:** `docs/superpowers/specs/2026-12-09-template-authoring-codemirror-design.md`

## Global Constraints

- `flowdoc-template-authoring` gains runtime dependencies: CodeMirror packages, `@lezer/common`, `@lezer/highlight`, and `@valtown/codemirror-json-schema`. React stays a peer dependency. The README's zero-runtime-dependency claims must be replaced.
- The server remains the validation and publish authority. Client JSON-Schema diagnostics are advisory and must never set `validation = 'valid'` or enable Publish.
- No server/API/OpenAPI/migration/Go changes.
- Package version stays `0.1.0` (unpublished).
- Keep existing accessible names: `Bucket`, `Scope`, `Format`, `Manifest source`, `Validate`, `Publish`, `Load an existing template`, `Publish template`, `Confirm publish`, `Cancel`, `Continue`. The editor is a multiline textbox named `Manifest source`.
- Keyboard: Tab moves focus out of the editor (no keyboard trap, no `indentWithTab`); Ctrl/Cmd+Space opens completion; Escape closes it.
- Source limit: 256 KiB hard cap unchanged; schema assistance is off above 128 KiB of UTF-8 source, with a visible hint.
- Externalize all new runtime dependencies in `tsup`; do not bundle duplicate CodeMirror copies.
- No `react-dom` or `createPortal`.
- YAML output/format behavior from the previous feature is unchanged; this plan only changes the editing surface.

## Review Focus

1. **Controlled-value integrity:** external source replacements (load, convert, reset) update the editor document exactly once without echo loops or re-invalidating an in-flight conversion, and user edits propagate once and keep the generation/invalidate behavior. (Pinned by Task 2's `externalValueChange` unit test, Task 3's test double, and Task 4's real-editor autocomplete/convert/typing path.)
2. **Accessibility and keyboard:** the editor is a labelled multiline textbox, Tab leaves it, completion is reachable by keyboard, and the focus ring is visible. (Pinned by Task 2's content attributes and Task 4's keyboard e2e.)
3. **Schema fidelity:** valid authoring input is not falsely flagged — omitted `defaultLocale` on schemas 1/2, `edit` capability, schema-3 `en`/`ar`, tree policy/placements — while unknown fields, bad enums, and missing required fields are flagged. (Pinned by Task 1's AJV valid/invalid fixtures.)
4. **Format switching:** YAML ↔ JSON reconfigures the language/schema without losing the document, and conversion/load still work. (Pinned by Task 2's compartment behavior and Task 4's e2e format switch.)
5. **Bundle isolation:** CodeMirror is absent from the main app chunk, present in the lazy authoring chunk, and the embedded Go build serves that chunk through the real BFF. (Pinned by Task 4's chunk inspection and e2e.)

---

### Task 1: Curated manifest source JSON Schema

**Files:**
- Create: `packages/template-authoring/src/manifest-schema.ts`
- Create: `packages/template-authoring/src/manifest-schema.test.ts`
- Modify: `packages/template-authoring/package.json` (devDependencies)
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: nothing.
- Produces: `export const manifestSchema: Record<string, unknown>` from `src/manifest-schema.ts` (internal, not re-exported from `src/index.ts`). The schema describes the **authoring input** for schemas 1, 2, and 3. Keep the exported type structural (`Record<string, unknown>`) so the published `.d.ts` never depends on the dev-only `json-schema` types.

- [ ] **Step 1: Add the dev-only schema validator and types**

Run from the repository root:

```bash
npm install --save-dev -w flowdoc-template-authoring ajv json-schema
```

Expected: `ajv` and `json-schema` appear under `devDependencies` only.

- [ ] **Step 2: Write the failing schema tests**

Create `packages/template-authoring/src/manifest-schema.test.ts` with AJV and these fixtures. Add the fixtures as shown; every valid fixture must pass and every invalid fixture must produce at least one error at the named path.

```ts
import Ajv, {type ErrorObject} from 'ajv';
import {describe, expect, it} from 'vitest';

import {manifestSchema} from './manifest-schema.js';

const ajv = new Ajv({allErrors: true, strict: false});
const validate = ajv.compile(manifestSchema);

function errorsFor(value: unknown): ErrorObject[] {
  validate(value);
  return validate.errors ?? [];
}

const schemaOne = {
  schema: 1,
  id: 'vendor-policy',
  version: '1.0.0',
  label: {en: 'Vendor policy'},
  approval: {mode: 'single', role: 'reviewer'},
  blocks: [
    {key: 'summary', type: 'paragraph', label: {en: 'Summary'}, required: true},
    {key: 'risks', type: 'bulleted-list', label: 'Risks', required: false, initialItems: ['One']},
    {key: 'matrix', type: 'table', label: {en: 'Matrix'}, required: false, table: {columns: ['A', 'B']}},
  ],
  checks: [
    {id: 'summary-present', kind: 'block_present', block: 'summary', message: 'Summary required'},
    {id: 'summary-words', kind: 'block_min_words', block: 'summary', min: 20, message: 'Too short', severity: 'advisory'},
  ],
};

const schemaTwo = {
  schema: 2,
  id: 'vendor-policy-v2',
  version: '2.0.0',
  label: 'Vendor policy v2',
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [{key: 'intro', label: {en: 'Introduction'}, lockOverrideRoles: ['owner']}],
  acl: {
    editor: {
      label: {en: 'Editor'},
      sections: {intro: ['read', 'comment', 'edit']},
    },
  },
  blocks: [
    {key: 'intro', type: 'paragraph', label: {en: 'Intro'}, required: true, section: 'intro', readonly: false},
  ],
  checks: [],
};

const schemaThree = {
  schema: 3,
  kind: 'tree',
  id: 'tree-policy',
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: 'Tree policy'},
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree']},
  },
  authoring: {
    presence: 'required',
    removal: 'subtree',
    addChildren: 'any',
    minChildren: 0,
    maxChildren: null,
    renamable: true,
    movable: {reorder: true, reparent: true},
  },
  sectionTypes: {
    summary: {
      label: {en: 'Summary'},
      content: {kind: 'document', template: {id: 'vendor-policy', version: '1.0.0'}},
      authoring: {presence: 'required'},
    },
    detail: {
      label: {en: 'Detail'},
      content: {kind: 'host', hostType: 'wiki', hostConfig: {page: 'x'}},
      hostTypes: ['wiki'],
      acl: {owner: ['read', 'edit']},
    },
  },
  tree: {
    root: {
      key: 'root',
      type: 'summary',
      label: {en: 'Root'},
      children: [
        {
          key: 'detail',
          type: 'detail',
          label: {en: 'Detail'},
          authoring: {presence: 'optional', initial: 'omitted'},
          children: [],
        },
      ],
    },
  },
};

describe('manifestSchema', () => {
  it('accepts schema-1 authoring input without defaultLocale', () => {
    expect(errorsFor(schemaOne)).toEqual([]);
  });

  it('accepts schema-2 input with the edit capability', () => {
    expect(errorsFor(schemaTwo)).toEqual([]);
  });

  it('accepts schema-3 input with tree policies, placements, and host content', () => {
    expect(errorsFor(schemaThree)).toEqual([]);
  });

  it('accepts a normalized schema-2 manifest using write', () => {
    const normalized = structuredClone(schemaTwo);
    normalized.acl.editor.sections.intro = ['read', 'comment', 'write'];
    expect(errorsFor(normalized)).toEqual([]);
  });

  it('rejects unknown root fields', () => {
    const errors = errorsFor({...schemaOne, nope: true});
    expect(errors.some((error) => error.keyword === 'additionalProperties')).toBe(true);
  });

  it('rejects an unsupported schema value', () => {
    const errors = errorsFor({...schemaOne, schema: 4});
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a missing approval on schema 1', () => {
    const missing = structuredClone(schemaOne) as {approval?: unknown};
    delete missing.approval;
    expect(errorsFor(missing).some((error) => error.keyword === 'required')).toBe(true);
  });

  it('rejects an unknown block type', () => {
    const bad = structuredClone(schemaOne);
    bad.blocks[0].type = 'video';
    expect(errorsFor(bad).length).toBeGreaterThan(0);
  });

  it('rejects a numeric version', () => {
    const bad = {...schemaOne, version: 1.0};
    expect(errorsFor(bad).length).toBeGreaterThan(0);
  });

  it('rejects a schema-3 defaultLocale outside en/ar', () => {
    expect(errorsFor({...schemaThree, defaultLocale: 'fr'}).length).toBeGreaterThan(0);
  });

  it('rejects a schema-3 placement missing children', () => {
    const bad = structuredClone(schemaThree);
    delete (bad.tree.root.children[0] as {children?: unknown}).children;
    expect(errorsFor(bad).some((error) => error.keyword === 'required')).toBe(true);
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -w flowdoc-template-authoring -- src/manifest-schema.test.ts`

Expected: FAIL because `./manifest-schema.js` does not exist.

- [ ] **Step 4: Implement `manifest-schema.ts`**

Export `manifestSchema: Record<string, unknown>` (or a local structural alias) using draft-07 (`$schema: 'http://json-schema.org/draft-07/schema#'`), `definitions`, and a top-level `oneOf` of the three source schemas.

Required shape and rules:

- **Localized text:** `oneOf` a non-empty string or an object with optional `en`/`ar` strings, `additionalProperties: false`, `minProperties: 1`.
- **Common fields:** `id` non-empty string; `version` string with pattern `^\d+\.\d+\.\d+$`; `label` localized text; `instructions` localized text (optional).
- **Schema 1** (`schema: const 1`): required `id`, `version`, `label`, `approval`, `blocks`, `checks`; optional `defaultLocale` (non-empty string) and `instructions`; `additionalProperties: false`.
  - `approval`: `{mode: const 'single', role: const 'reviewer'}`, closed.
  - `blocks`: array of schema-1 blocks.
  - `checks`: array of checks.
- **Schema 2** (`schema: const 2`): required `id`, `version`, `label`, `workflow`, `sections`, `blocks`, `checks`; optional `defaultLocale`, `instructions`, `acl`; `additionalProperties: false`.
  - `workflow`: `{id: non-empty string, version: integer}`, closed.
  - `sections`: array, `minItems: 1`, each `{key, label, instructions?, lockOverrideRoles?: string[]}`, closed.
  - `acl`: object whose values are `{label, sections: object of capability arrays}`, closed; input capabilities are `read|comment|edit|write|review`.
  - `blocks`: array of schema-2 blocks (schema-1 block plus optional `section` string and `readonly` boolean).
- **Schema 3** (`schema: const 3`): required `kind: const 'tree'`, `id`, `version`, `defaultLocale` (enum `en`/`ar`), `label`, `acl`, `authoring`, `sectionTypes`, `tree`; optional `instructions`, `legacyMigration`; `additionalProperties: false`.
  - `acl`: object of `{label, capabilities: array of read|comment|edit|review|manage_tree}`, closed objects.
  - `authoring`: complete policy: required `presence` (required|optional), `removal` (subtree|promote|forbid), `addChildren` (`any` | `none` | string[]), `minChildren` integer `>= 0`, `maxChildren` integer `>= 0` or null, `renamable` boolean, `movable` `{reorder: boolean, reparent: boolean}`, closed.
  - `sectionTypes`: object of `{label, instructions?, content, hostTypes?: string[], authoring?: partial policy, acl?: object of tree capabilities}`, closed; `minProperties: 1`; keys are arbitrary strings.
  - `placement`: required `key`, `type`, `label`, `children`; optional `instructions`, `content`, `authoring` (partial policy plus `initial: included|omitted`), `acl` (object of tree capabilities), closed; `children` is an array of placements (recursive `$ref`).
  - `content`: `oneOf` `{kind: const 'document', template?: {id, version}}` or `{kind: const 'host', hostType: string, hostConfig: open object, hostRoleExpectations?: {read?: string[], edit?: string[]}}`, closed.
  - `tree`: `{root: placement}`, closed.
  - `legacyMigration`: `{rootPlacement: string, sectionType: string}`, closed.
- **Blocks (shared):** required `key`, `type`, `label`, `required`; `type` enum `heading|paragraph|bulleted-list|numbered-list|table`; optional `level` integer 1–6, `instructions`, `initialText`, `initialItems: string[]`, `table: {columns: string[], initialRows?: string[][]}`; closed.
- **Checks:** required `id`, `kind`, `block`, `message`; `kind` enum `block_present|block_filled|block_min_words|table_min_rows|table_required_cells`; optional `min` integer, `columns: string[]`, `severity` enum `blocking|advisory`; closed.
- Add a comment at the top: this is the **authoring input** schema, advisory only; the server (`packages/server/src/templates/validate.ts` and `tree-manifest.ts`) is authoritative. Note the input/normalized differences (`defaultLocale` optional on 1/2; `edit` accepted and normalized to `write`).

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npm test -w flowdoc-template-authoring -- src/manifest-schema.test.ts`

Expected: PASS (all cases). If AJV's `strict` mode complains about an unknown keyword, keep `strict: false` in the test and do not weaken the schema.

- [ ] **Step 6: Run the package typecheck**

Run: `npm run typecheck -w flowdoc-template-authoring`

Expected: exit 0.

- [ ] **Step 7: Commit**

```bash
git add packages/template-authoring/src/manifest-schema.ts packages/template-authoring/src/manifest-schema.test.ts packages/template-authoring/package.json package-lock.json
git commit -m "feat(template-authoring): add an advisory manifest source schema"
```

---

### Task 2: CodeMirror `SourceEditor` wrapper

**Files:**
- Create: `packages/template-authoring/src/SourceEditor.tsx`
- Create: `packages/template-authoring/src/editor-utils.ts`
- Create: `packages/template-authoring/src/editor-utils.test.ts`
- Modify: `packages/template-authoring/src/styles.css`
- Modify: `packages/template-authoring/package.json` (runtime dependencies)
- Modify: `packages/template-authoring/tsup.config.ts`
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: `manifestSchema` is not imported here; the schema arrives as a prop.
- Produces:

```ts
export const SCHEMA_ASSIST_MAX_BYTES = 128 * 1024;
export function shouldOfferSchemaAssist(source: string): boolean;
export function externalValueChange(
  current: string,
  next: string,
): {changes: {from: number; to: number; insert: string}; selection: {anchor: number}} | null;

export type SourceEditorProps = {
  value: string;
  format: TemplateSourceFormat;
  onChange: (value: string) => void;
  schema: Record<string, unknown>;
  assistEnabled: boolean;
  labelId: string;
  hintId: string;
};
export function SourceEditor(props: SourceEditorProps): JSX.Element;
```

- [ ] **Step 1: Add the CodeMirror and schema dependencies**

Run from the repository root:

```bash
npm install -w flowdoc-template-authoring \
  @codemirror/state @codemirror/view @codemirror/language @codemirror/commands \
  @codemirror/search @codemirror/autocomplete @codemirror/lint \
  @codemirror/lang-yaml @codemirror/lang-json @lezer/common @lezer/highlight \
  @valtown/codemirror-json-schema
```

Expected: all appear under `dependencies` (not `devDependencies`); React remains the only peer.

- [ ] **Step 2: Write the failing assist-cutoff tests**

Create `packages/template-authoring/src/editor-utils.test.ts`:

```ts
import {describe, expect, it} from 'vitest';

import {
  SCHEMA_ASSIST_MAX_BYTES,
  externalValueChange,
  shouldOfferSchemaAssist,
} from './editor-utils.js';

describe('shouldOfferSchemaAssist', () => {
  it('offers assistance for empty and small sources', () => {
    expect(shouldOfferSchemaAssist('')).toBe(true);
    expect(shouldOfferSchemaAssist('schema: 1\n')).toBe(true);
  });

  it('uses UTF-8 bytes, not code units', () => {
    const atLimit = 'é'.repeat(SCHEMA_ASSIST_MAX_BYTES / 2);
    expect(atLimit.length).toBe(SCHEMA_ASSIST_MAX_BYTES / 2);
    expect(shouldOfferSchemaAssist(atLimit)).toBe(true);
    expect(shouldOfferSchemaAssist(`${atLimit}x`)).toBe(false);
  });

  it('turns assistance off above the cutoff', () => {
    expect(shouldOfferSchemaAssist('x'.repeat(SCHEMA_ASSIST_MAX_BYTES + 1))).toBe(false);
  });
});

describe('externalValueChange', () => {
  it('returns null when the document already matches', () => {
    expect(externalValueChange('same', 'same')).toBeNull();
  });

  it('replaces the whole document and anchors the cursor at the start', () => {
    expect(externalValueChange('old', 'new')).toEqual({
      changes: {from: 0, to: 3, insert: 'new'},
      selection: {anchor: 0},
    });
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -w flowdoc-template-authoring -- src/editor-utils.test.ts`

Expected: FAIL because `./editor-utils.js` does not exist.

- [ ] **Step 4: Implement `editor-utils.ts`**

```ts
export const SCHEMA_ASSIST_MAX_BYTES = 128 * 1024;

export function shouldOfferSchemaAssist(source: string): boolean {
  return new TextEncoder().encode(source).length <= SCHEMA_ASSIST_MAX_BYTES;
}

export function externalValueChange(
  current: string,
  next: string,
): {changes: {from: number; to: number; insert: string}; selection: {anchor: number}} | null {
  if (current === next) return null;
  return {
    changes: {from: 0, to: current.length, insert: next},
    selection: {anchor: 0},
  };
}
```

Run the test again and expect PASS.

- [ ] **Step 5: Implement `SourceEditor.tsx`**

Use one `EditorView` for the component lifetime. Exact behavior:

- `const hostRef = useRef<HTMLDivElement>(null); const viewRef = useRef<EditorView | null>(null);`
- `const language = useRef(new Compartment()).current;`
- Keep the latest `onChange` in a ref; the update listener calls it only when `update.docChanged`, with `update.state.doc.toString()`.
- Keep an `applyingExternal` ref. In the update listener, when `update.docChanged`, first check that ref: if it is set, reset it and return **without** calling `onChange` (the parent already owns that value). Otherwise call `onChange`. This prevents programmatic load/convert replacements from echoing back as author edits and invalidating an in-flight conversion validation.
- On mount (`useEffect(..., [])`), create the view in `hostRef.current` with:
  - `lineNumbers()`, `highlightActiveLineGutter()`, `highlightSpecialChars()`, `history()`, `foldGutter()`, `drawSelection()`, `dropCursor()`, `indentOnInput()`, `syntaxHighlighting(defaultHighlightStyle, {fallback: true})`, `bracketMatching()`, `closeBrackets()`, `highlightActiveLine()`, `highlightSelectionMatches()`, `search({top: true})`, `EditorState.tabSize.of(2)`, `indentUnit.of('  ')`, `EditorView.lineWrapping`.
  - `keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, ...lintKeymap])` — do **not** include `indentWithTab`.
  - `language.of(languageExtensions(format, schema, assistEnabled))` where:

```ts
function languageExtensions(
  format: TemplateSourceFormat,
  schema: Record<string, unknown>,
  assistEnabled: boolean,
): Extension {
  if (!assistEnabled) return format === 'yaml' ? yaml() : json();
  return format === 'yaml'
    ? yamlSchema(schema as unknown as JSONSchema7)
    : jsonSchema(schema as unknown as JSONSchema7);
}
```

  - Import `type {JSONSchema7} from 'json-schema'` only for the cast; do not expose it in `SourceEditorProps`.

  - `EditorView.contentAttributes.of({role: 'textbox', 'aria-labelledby': labelId, 'aria-describedby': hintId, 'aria-multiline': 'true', spellcheck: 'false', autocapitalize: 'off'})`.
  - A light `EditorView.theme` for content font, gutters, active line, selection, and lint markers consistent with the app.
- On `[format, schema, assistEnabled]`, dispatch `language.reconfigure(languageExtensions(...))`.
- On `[value]`, compute `externalValueChange(view.state.doc.toString(), value)`. If it is non-null, set `applyingExternal.current = true` and dispatch `{...change, annotations: Transaction.addToHistory.of(false)}`. If it is null, do nothing.
- On unmount, `view.destroy()`.
- Render `<div className="fta-editor" ref={hostRef} />`.
- Import `type {JSONSchema7} from 'json-schema'` and `type {TemplateSourceFormat} from './types.js'`.
- Import `yamlSchema` from `@valtown/codemirror-json-schema/yaml` and `jsonSchema` from `@valtown/codemirror-json-schema`.

- [ ] **Step 6: Add the editor styles and remove the textarea styles**

In `packages/template-authoring/src/styles.css`:

- Remove the `.fta-source` textarea block.
- Add a wrapper with a border/radius, a fixed editor height (`22rem`), internal scrolling, and a `:focus-within` outline matching the app's `#1d4ed8` focus ring.
- Style `.cm-editor`, `.cm-scroller`, `.cm-content`, `.cm-gutters`, `.cm-activeLine`, `.cm-selectionBackground`, and the lint gutter to match the light app theme; use the same monospace stack and `0.85rem` size as the old textarea.

- [ ] **Step 7: Externalize the runtime dependencies in tsup**

In `packages/template-authoring/tsup.config.ts`, change `external` to:

```ts
external: [
  'react',
  /^@codemirror\//,
  /^@lezer\//,
  /^@valtown\//,
],
```

- [ ] **Step 8: Verify the wrapper compiles and the dependency boundary is right**

Run:

```bash
npm run typecheck -w flowdoc-template-authoring
npm run build -w flowdoc-template-authoring
```

Expected: both exit 0. Inspect `dist/index.js`: it must contain imports from `@codemirror/*` and `@valtown/codemirror-json-schema`, and `dist/index.js` must not grow by the size of CodeMirror (it is externalized). `dist/index.css` contains only the wrapper/layout rules we add (`.fta-editor`, `.fta-editor .cm-*`); CodeMirror injects its full theme at runtime.

- [ ] **Step 9: Commit**

```bash
git add packages/template-authoring/src/SourceEditor.tsx \
  packages/template-authoring/src/editor-utils.ts \
  packages/template-authoring/src/editor-utils.test.ts \
  packages/template-authoring/src/styles.css \
  packages/template-authoring/package.json \
  packages/template-authoring/tsup.config.ts \
  package-lock.json
git commit -m "feat(template-authoring): add a CodeMirror source editor"
```

---

### Task 3: Wire the editor into `TemplateAuthoring`, tests, and docs

**Files:**
- Modify: `packages/template-authoring/src/TemplateAuthoring.tsx`
- Modify: `packages/template-authoring/src/TemplateAuthoring.test.tsx`
- Modify: `packages/template-authoring/README.md`
- Modify: `docs/superpowers/specs/2026-12-09-template-authoring-design.md`
- Modify: `docs/superpowers/specs/2026-12-09-template-authoring-yaml-design.md`
- Modify: `docs/runbooks/release-packages.md` (runtime-dependency note in the template-authoring section)

**Interfaces:**
- Consumes: `SourceEditor`, `manifestSchema`, `shouldOfferSchemaAssist`.
- Produces: unchanged public API; the component renders the CodeMirror editor.

- [ ] **Step 1: Write the failing editor-integration test**

In `TemplateAuthoring.test.tsx`, add a module mock before the component import and keep every existing test using `screen.getByLabelText('Manifest source')`:

```tsx
vi.mock('./SourceEditor.js', () => ({
  SourceEditor: ({
    value,
    onChange,
    format,
  }: {
    value: string;
    onChange: (value: string) => void;
    format: string;
  }) => (
    <textarea
      aria-label="Manifest source"
      data-format={format}
      autoCapitalize="off"
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  ),
}));
```

Add:

```tsx
it('passes the selected format and source to the editor', async () => {
  render(<TemplateAuthoring client={client} />);
  const source = screen.getByLabelText('Manifest source');
  expect(source.getAttribute('data-format')).toBe('yaml');
  fireEvent.change(source, {target: {value: SOURCE}});
  fireEvent.change(screen.getByLabelText('Format'), {target: {value: 'json'}});
  expect(screen.getByLabelText('Manifest source').getAttribute('data-format')).toBe('json');
});

it('shows the advisory schema note and the large-source cutoff note', () => {
  render(<TemplateAuthoring client={client} />);
  expect(screen.getByText(/Inline suggestions and checks are advisory/i)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Manifest source'), {
    target: {value: 'x'.repeat(128 * 1024 + 1)},
  });
  expect(screen.getByText(/Inline suggestions are off for large sources/i)).toBeTruthy();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w flowdoc-template-authoring -- src/TemplateAuthoring.test.tsx`

Expected: the new format/cutoff tests FAIL because the component still renders a textarea and no notes.

- [ ] **Step 3: Replace the textarea with `SourceEditor`**

In `TemplateAuthoring.tsx`:

- Import `SourceEditor` from `./SourceEditor.js`, `manifestSchema` from `./manifest-schema.js`, and `shouldOfferSchemaAssist` from `./editor-utils.js`.
- Replace the `sourceId` usage with a visible label id, and add a hint id:

```tsx
const sourceLabelId = useId();
const sourceHintId = useId();
const assistEnabled = shouldOfferSchemaAssist(source);

const handleSourceChange = (value: string): void => {
  setSource(value);
  invalidate();
};
```

- Replace the label/textarea block with:

```tsx
<div className="fta-field">
  <label id={sourceLabelId}>Manifest source</label>
  <SourceEditor
    value={source}
    format={format}
    onChange={handleSourceChange}
    schema={manifestSchema}
    assistEnabled={assistEnabled}
    labelId={sourceLabelId}
    hintId={sourceHintId}
  />
  <p id={sourceHintId} className="fta-hint">
    {source.length} characters. Maximum source size: 256 KiB in UTF-8 bytes.{' '}
    {assistEnabled
      ? 'Inline suggestions and checks are advisory; Validate is authoritative.'
      : 'Inline suggestions are off for large sources.'}
  </p>
</div>
```

- Remove the now-unused `sourceId` and the `<textarea>` attributes. Do not change validate/load/convert/publish logic.

- [ ] **Step 4: Run the focused component tests to verify they pass**

Run: `npm test -w flowdoc-template-authoring -- src/TemplateAuthoring.test.tsx`

Expected: PASS, including the existing load/convert/validate/publish/stale-race tests.

- [ ] **Step 5: Update the package README**

Replace the zero-runtime-dependency claims (lines ~20–23, ~69, ~158) and add an editor section:

- The authoring surface now includes a CodeMirror 6 editor with YAML/JSON highlighting, line numbers, folding, search, bracket matching, undo/redo, completion, and inline schema checks.
- It is advisory: the server still validates and Publish is gated on a successful server validation.
- Keyboard: Tab moves focus out of the editor; Ctrl/Cmd+Space opens completion; Escape closes it.
- Inline assistance is off above 128 KiB; the 256 KiB hard cap is unchanged.
- The package now has runtime dependencies (CodeMirror + the JSON-Schema extension); React remains a peer. Recommend lazy-loading the authoring route so the editor is not in the main bundle.
- Update the install/compatibility wording accordingly.

- [ ] **Step 6: Update the original design doc**

In `docs/superpowers/specs/2026-12-09-template-authoring-design.md`:

- Replace the "no code-editor package" non-goal bullet with a pointer to the CodeMirror design doc.
- Replace the plain-textarea description in the Source/editor step with the CodeMirror editor description.
- Update the two "no runtime dependencies" claims to say the editor ships CodeMirror runtime dependencies and React remains a peer.
- Keep the server-authority language.
- In `docs/superpowers/specs/2026-12-09-template-authoring-yaml-design.md`, replace its two zero-runtime-dependency statements with a pointer to the CodeMirror design; the YAML behavior itself is unchanged.

- [ ] **Step 7: Add the runtime-dependency note to the release runbook**

In the `flowdoc-template-authoring` section of `docs/runbooks/release-packages.md`, note that the package now has runtime dependencies installed by `npm install`, so the clean-app check installs the tarball plus its dependencies (the existing command already does this; update the prose and keep the typecheck/import check).

- [ ] **Step 8: Run the package verification**

Run:

```bash
npm test -w flowdoc-template-authoring
npm run typecheck -w flowdoc-template-authoring
npm run build -w flowdoc-template-authoring
```

Expected: all pass.

- [ ] **Step 9: Commit**

```bash
git add packages/template-authoring/src/TemplateAuthoring.tsx \
  packages/template-authoring/src/TemplateAuthoring.test.tsx \
  packages/template-authoring/README.md \
  docs/superpowers/specs/2026-12-09-template-authoring-design.md \
  docs/superpowers/specs/2026-12-09-template-authoring-yaml-design.md \
  docs/runbooks/release-packages.md
git commit -m "feat(template-authoring): use the CodeMirror editor in authoring"
```

---

### Task 4: Lazy routes, real-editor e2e, and branch verification

**Files:**
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/flowdoc-app/web/src/App.tsx`
- Modify: `scripts/app-showcase-e2e.mjs`

**Interfaces:**
- Consumes: the built package with the CodeMirror editor.
- Produces: lazy authoring routes in both apps and an updated Playwright proof.

- [ ] **Step 1: Lazy-load the authoring page in the sandbox**

In `apps/web/src/App.tsx`, replace the static `TemplateAuthoringPage` import with:

```tsx
const TemplateAuthoringPage = lazy(() =>
  import('./pages/TemplateAuthoringPage').then((module) => ({
    default: module.TemplateAuthoringPage,
  })),
);
```

Import `lazy` and `Suspense` from `react`, and wrap `<Routes>`:

```tsx
<Suspense fallback={<div className="page" aria-busy="true"><p>Loading…</p></div>}>
  <Routes>…</Routes>
</Suspense>
```

- [ ] **Step 2: Lazy-load the authoring page in the showcase**

In `apps/flowdoc-app/web/src/App.tsx`, do the same for `TemplateAuthoringPage`, wrapping the `<Routes>` inside `AppShell` with:

```tsx
<Suspense fallback={<div className="loading">Loading…</div>}>
  <Routes>…</Routes>
</Suspense>
```

- [ ] **Step 3: Update the Playwright authoring proof**

In `scripts/app-showcase-e2e.mjs`:

- Wait for the editor as `page1.getByRole('textbox', {name: 'Manifest source'})` instead of `getByLabel`.
- Add a keyboard-accessibility check: focus the editor, press `Tab`, and assert the active element is not inside `.cm-editor` (no keyboard trap). Click the editor again.
- Add a schema-completion step before entering the final source: insert `schema: 1\n`, press `Control+Space`, wait for `.cm-tooltip-autocomplete` to become visible, assert its text contains `id`, then press `Escape`.
- Add a real-editor typing step: select `Format = json` first, then click the editor, select all (`ControlOrMeta+A`), and `page1.keyboard.insertText(templateSource)`. Do not rely on `fill` for the contenteditable.
- Validate and wait for the preview as today.
- Add a conversion step after the valid preview: click `Convert to YAML` (the format is JSON), then click Publish. The publish click must wait for the conversion's re-validation to complete; Playwright's auto-wait handles the disabled button. This exercises an external document replacement, re-validation, and the echo guard.
- Keep the publish confirmation, success banner, Continue, gallery, document, Vendor policy, and two-tab proof unchanged.

- [ ] **Step 4: Run the app test suites and builds**

Run:

```bash
npm test -w @lexical-collab/web
npm test -w @flowdoc/app-web
npm run typecheck -w @lexical-collab/web
npm run typecheck -w @flowdoc/app-web
npm run app:build
```

Expected: all pass. If an app test renders the lazy route, await the lazy component; do not remove the lazy loading.

- [ ] **Step 5: Verify bundle isolation**

Run:

```bash
grep -rl "cm-editor" apps/web/dist/assets/*.js apps/flowdoc-app/web/dist/assets/*.js
```

Expected: only a lazy authoring chunk (not the main `index-*.js`) contains the editor. Inspect the main JS chunk explicitly and record the authoring chunk size in the report. The global CSS may contain our `.fta-editor .cm-*` layout selectors; that is expected.

- [ ] **Step 6: Run the real-editor e2e proof**

Run `npm run app:e2e`. If the default ports are held by another stack, use the documented `APP_API_PORT`, `APP_COLLAB_PORT`, `APP_WS_HEALTH_PORT`, `APP_BFF_PORT`, `APP_WEB_PORT`, and `COMPOSE_PROJECT_NAME` overrides. Capture the result. If the known pre-existing two-tab write-rate flake blocks the run, report it honestly; do not claim a pass.

- [ ] **Step 7: Run the full branch verification**

Run:

```bash
npm test
npm run app:go:test
npm pack -w flowdoc-template-authoring --dry-run
```

Expected: package/app suites pass; Go packages pass; the tarball contains `dist/*` plus docs, no `src`/tests, and `package.json` declares the new runtime dependencies. The server suite may retain its known unrelated `api-auth-http` 429 flakes; report them honestly and re-run the server suite alone if needed.

Run the clean-app check from the release runbook (install the tarball plus React/TypeScript into a temp app and typecheck the import). Expected: exit 0.

- [ ] **Step 8: Commit**

```bash
git add apps/web/src/App.tsx \
  apps/flowdoc-app/web/src/App.tsx \
  scripts/app-showcase-e2e.mjs
git commit -m "feat(apps): lazy-load the CodeMirror authoring route"
```
