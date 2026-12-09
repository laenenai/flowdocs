# Template Authoring YAML Loading and Conversion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Load existing templates in the author's selected format (YAML by default) and let the editor convert its source between YAML and JSON without adding a runtime dependency.

**Architecture:** Add a small, pure YAML emitter to the package. Route both the load-existing path and a new convert action through one formatter that renders an already-normalized manifest as YAML or pretty JSON. Conversion rewrites the source from the validated manifest and immediately re-validates it, so Publish stays gated on a validation of the exact current text.

**Tech Stack:** TypeScript, React 18, Vitest, tsup; `yaml@^2.9.1` as a **devDependency only** for round-trip tests (the server uses the same library).

**Spec:** `docs/superpowers/specs/2026-12-09-template-authoring-yaml-design.md`

## Global Constraints

- `flowdoc-template-authoring` keeps **zero runtime dependencies**. `yaml` is a devDependency only and must not appear in `dependencies` or in the published tarball's runtime requirements.
- No client-side YAML parsing. YAML→JSON conversion uses the server-normalized manifest; the server remains the only parser and validator.
- No server, API, OpenAPI, migration, or Go changes.
- The package version stays `0.1.0` (it is still unpublished).
- Keep existing accessible names: `Bucket`, `Scope`, `Format`, `Manifest source`, `Validate`, `Publish`, `Load an existing template`, `Publish template`, `Confirm publish`, `Cancel`, `Continue`. New action names are exactly `Convert to YAML` and `Convert to JSON`.
- No `react-dom` or `createPortal`.
- Output YAML uses two-space indentation, block style, and one trailing newline.
- `TemplateSourceFormat` remains `'yaml' | 'json'`; the editor's initial format remains `'yaml'`.

## Review Focus

1. **String coercion:** values such as `yes`, `no`, `on`, `off`, `true`, `false`, `null`, `~`, `1.0`, `- item`, `a: b`, `a # b`, strings with leading/trailing spaces, and multi-line strings must round-trip to the identical string, not a boolean/number/comment/plain-scalar corruption. (Pinned by Task 1's quoting and round-trip tests.)
2. **Structural fidelity:** arrays of mappings, empty objects/arrays, nested mappings, and deep indentation must parse back deep-equal; invalid YAML would make a converted source unpublishable. (Pinned by Task 1's fixture round-trips and exact nested output.)
3. **Validation invariant:** a conversion must never leave Publish enabled on text the server has not validated; a failed re-validation must disable Publish and show the error. (Pinned by Task 2's failed-revalidation test.)
4. **Stale async:** editing the source while a conversion's re-validation is in flight must drop the stale result and keep Publish disabled. (Pinned by Task 2's deferred conversion race test; the existing stale-validation and stale-load tests must keep passing.)
5. **Load format:** loading must honor the currently selected format, must not silently force JSON, and must discard a load if the format changed while it was pending. (Pinned by Task 2's YAML-default, JSON-selected, and format-change-mid-load tests.)

---

### Task 1: Dependency-free YAML emitter

**Files:**
- Create: `packages/template-authoring/src/yaml.ts`
- Create: `packages/template-authoring/src/yaml.test.ts`
- Modify: `packages/template-authoring/package.json` (devDependencies only)
- Modify: `package-lock.json` (result of the install)

**Interfaces:**
- Consumes: nothing.
- Produces: `export function manifestToYaml(value: unknown): string` in `packages/template-authoring/src/yaml.ts`. The function is internal to the package (not re-exported from `src/index.ts`), is total for JSON-compatible input, and returns block-style YAML with two-space indentation and one trailing newline.

- [ ] **Step 1: Add the dev-only round-trip parser**

Run from the repository root:

```bash
npm install --save-dev -w flowdoc-template-authoring yaml@^2.9.1
```

Expected: `packages/template-authoring/package.json` gains `"yaml": "^2.9.1"` under `devDependencies` only; `package-lock.json` updates. It must not appear under `dependencies` or `peerDependencies`.

- [ ] **Step 2: Write the failing emitter tests**

Create `packages/template-authoring/src/yaml.test.ts` with these tests (add the inline fixtures exactly as written):

```ts
import {parse} from 'yaml';
import {describe, expect, it} from 'vitest';

import {manifestToYaml} from './yaml.js';

const schemaOne = {
  schema: 1,
  id: 'policy',
  version: '1.0.0',
  label: {en: 'Policy'},
  sections: [{key: 'summary', label: {en: 'Summary'}}],
  blocks: [
    {key: 'summary', type: 'paragraph', required: true, label: {en: 'Summary'}},
  ],
  checks: [],
};

const schemaTwo = {
  schema: 2,
  id: 'policy-two',
  version: '2.0.0',
  label: {en: 'Policy two', de: 'Richtlinie zwei'},
  sections: [
    {key: 'intro', label: {en: 'Introduction'}},
    {key: 'rules', label: {en: 'Rules'}},
  ],
  blocks: [
    {key: 'intro', type: 'paragraph', required: false, label: {en: 'Intro'}},
    {key: 'rules', type: 'paragraph', required: true, label: {en: 'Rules'}},
  ],
  checks: [{key: 'rules-check', label: {en: 'Rules read'}}],
};

const schemaThree = {
  schema: 3,
  kind: 'tree',
  id: 'tree-policy',
  version: '1.0.0',
  label: {en: 'Tree policy'},
  sectionTypes: {
    summary: {label: {en: 'Summary'}, authoring: {presence: 'required'}},
    detail: {label: {en: 'Detail'}, authoring: {presence: 'optional'}},
  },
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: ['edit', 'review']},
  },
  tree: {
    root: {
      key: 'root',
      type: 'summary',
      children: [{key: 'detail', type: 'detail', children: []}],
    },
  },
};

describe('manifestToYaml', () => {
  it('emits a readable mapping with one trailing newline', () => {
    expect(
      manifestToYaml({
        schema: 2,
        id: 'vendor-policy',
        version: '1.0.0',
        label: {en: 'Vendor policy'},
      }),
    ).toBe(
      'schema: 2\nid: vendor-policy\nversion: 1.0.0\nlabel:\n  en: Vendor policy\n',
    );
  });

  it('quotes strings YAML would otherwise coerce or misread', () => {
    const value = {
      version: '1.0',
      yes: 'yes',
      no: 'no',
      on: 'on',
      off: 'off',
      nullish: 'null',
      tilde: '~',
      colon: 'a: b',
      hash: 'a # b',
      leading: '- item',
      padded: ' padded ',
      quoted: '"x"',
      hex: '0x10',
      infinity: '.inf',
    };
    const yaml = manifestToYaml(value);
    expect(yaml).toContain('version: "1.0"');
    expect(yaml).toContain('yes: "yes"');
    expect(yaml).toContain('nullish: "null"');
    expect(yaml).toContain('colon: "a: b"');
    expect(yaml).toContain('hash: "a # b"');
    expect(yaml).toContain('leading: "- item"');
    expect(yaml).toContain('padded: " padded "');
    expect(yaml).toContain('hex: "0x10"');
    expect(yaml).toContain('infinity: ".inf"');
    expect(parse(yaml)).toEqual(value);
  });

  it('emits compact arrays of mappings', () => {
    const value = {
      schema: 3,
      sectionTypes: {summary: {label: {en: 'Summary'}}},
      tree: {
        root: {
          key: 'root',
          type: 'summary',
          children: [{key: 'detail', type: 'summary'}],
        },
      },
    };
    expect(manifestToYaml(value)).toBe(
      [
        'schema: 3',
        'sectionTypes:',
        '  summary:',
        '    label:',
        '      en: Summary',
        'tree:',
        '  root:',
        '    key: root',
        '    type: summary',
        '    children:',
        '      - key: detail',
        '        type: summary',
      ].join('\n') + '\n',
    );
    expect(parse(manifestToYaml(value))).toEqual(value);
  });

  it('uses literal blocks for multi-line strings', () => {
    const value = {instructions: 'line one\nline two'};
    expect(manifestToYaml(value)).toBe('instructions: |-\n  line one\n  line two\n');
    expect(parse(manifestToYaml(value))).toEqual(value);
    expect(parse(manifestToYaml({text: 'one\n'}))).toEqual({text: 'one\n'});
    expect(parse(manifestToYaml({items: ['a\nb']}))).toEqual({items: ['a\nb']});
  });

  it('round-trips empty containers, scalars, and unicode', () => {
    const value = {
      emptyMap: {},
      emptyList: [],
      enabled: false,
      count: 0,
      label: 'café',
      note: 'null',
    };
    expect(parse(manifestToYaml(value))).toEqual(value);
  });

  it('round-trips complete schema fixtures', () => {
    for (const manifest of [schemaOne, schemaTwo, schemaThree]) {
      expect(parse(manifestToYaml(manifest))).toEqual(manifest);
    }
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -w flowdoc-template-authoring -- src/yaml.test.ts`

Expected: FAIL because `./yaml.js` does not exist.

- [ ] **Step 4: Implement `manifestToYaml` in `packages/template-authoring/src/yaml.ts`**

Implement these exact signatures and rules:

```ts
export function manifestToYaml(value: unknown): string;

function emitTop(value: unknown, lines: string[]): void;
function emitMapping(map: Record<string, unknown>, indent: number, lines: string[]): void;
function emitSequence(items: unknown[], indent: number, lines: string[]): void;
function emitEntry(value: unknown, childIndent: number, head: string, lines: string[]): void;
function scalar(value: unknown, indent: number): {inline: string} | {block: {header: string; lines: string[]}};
function keyLabel(key: string): string;
function plainString(value: string): string | null;
```

Rules:

- `manifestToYaml` collects lines with the helpers and returns `lines.join('\n') + '\n'`.
- `isMapping(value)` means a non-null object that is not an array.
- Scalars: `null` and `undefined` → `null`; booleans → `true`/`false`; finite numbers → `String(number)`; non-finite numbers → `null`; strings → plain, block, or quoted.
- `plainString` accepts a string only when all hold: non-empty; equal to its own trim; no `\n`, `\r`, or `\t`; first character matches `[A-Za-z0-9_./]`; does not contain `: ` or ` #`; does not end with `:` or `#`; does not match `/^(?:true|false|null|~|yes|no|on|off|y|n)$/i`; does not match `/^[-+]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|\.(?:inf|nan))$/i`.
- All other strings use `JSON.stringify(value)` (JSON double-quoted escaping is valid YAML).
- `keyLabel` uses the key plain only when it matches `/^[A-Za-z_][A-Za-z0-9_-]*$/`; otherwise `JSON.stringify(key)`.
- Block scalar: use only when the string contains `\n`, has no `\r` or `\t`, does not start with `\n`, has no line with leading or trailing spaces, and is not all empty lines. Header is `|` when the string ends with `\n`, else `|-`; content lines are prefixed with `childIndent` spaces (blank lines stay blank).
- Mapping: each entry emits `${pad}${keyLabel(key)}:` as the head, then a scalar inline, `{}`/`[]` for empty containers, or nested lines at `indent + 2`.
- Sequence: each item is `- ` + scalar; an empty container is `- {}`/`- []`; a non-empty mapping starts `- key: value` and puts subsequent keys at `indent + 2` with their nested values at `indent + 4`; a nested sequence is `-` followed by lines at `indent + 2`.
- Deterministic: iterate `Object.entries` in insertion order and skip `undefined` entries.
- Never throw for JSON-compatible input.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npm test -w flowdoc-template-authoring -- src/yaml.test.ts`

Expected: PASS (all cases).

- [ ] **Step 6: Run the package typecheck and build**

Run:

```bash
npm run typecheck -w flowdoc-template-authoring
npm run build -w flowdoc-template-authoring
```

Expected: both exit 0. `dist/index.js` must not contain an import of `yaml` (the emitter does not import it).

- [ ] **Step 7: Commit**

```bash
git add packages/template-authoring/src/yaml.ts packages/template-authoring/src/yaml.test.ts packages/template-authoring/package.json package-lock.json
git commit -m "feat(template-authoring): add a dependency-free YAML emitter"
```

---

### Task 2: Load in the selected format and convert the source

**Files:**
- Modify: `packages/template-authoring/src/TemplateAuthoring.tsx`
- Modify: `packages/template-authoring/src/TemplateAuthoring.test.tsx`
- Modify: `packages/template-authoring/README.md`
- Modify: `docs/superpowers/specs/2026-12-09-template-authoring-design.md`

**Interfaces:**
- Consumes: `manifestToYaml(value: unknown): string` from `./yaml.js` (Task 1).
- Produces: no new public API. The component gains a `Convert to YAML` / `Convert to JSON` action and loads existing templates in the selected format.

- [ ] **Step 1: Write the failing load-format tests**

In `packages/template-authoring/src/TemplateAuthoring.test.tsx`, replace the existing `loads an existing template as JSON` test with these two tests:

```ts
it('loads an existing template as YAML by default', async () => {
  client.listTemplates.mockResolvedValueOnce([summary()]);
  client.getTemplate.mockResolvedValueOnce({
    templateId: 't',
    version: '1.0.0',
    scope: 'bucket',
    label: 'T',
    manifest: {schema: 2, id: 't', version: '1.0.0'},
  });
  render(<TemplateAuthoring client={client} />);
  const option = await screen.findByRole('option', {name: /1\.0\.0/});
  fireEvent.change(screen.getByLabelText('Load an existing template'), {
    target: {value: option.getAttribute('value')},
  });
  await waitFor(() =>
    expect((screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value).toContain('schema: 2'),
  );
  const source = screen.getByLabelText('Manifest source') as HTMLTextAreaElement;
  expect(source.value).toContain('id: t');
  expect(source.value).not.toContain('"schema"');
  expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('yaml');
});

it('loads an existing template as pretty JSON when JSON is selected', async () => {
  client.listTemplates.mockResolvedValueOnce([summary()]);
  client.getTemplate.mockResolvedValueOnce({
    templateId: 't',
    version: '1.0.0',
    scope: 'bucket',
    label: 'T',
    manifest: {schema: 2, id: 't', version: '1.0.0'},
  });
  render(<TemplateAuthoring client={client} />);
  fireEvent.change(screen.getByLabelText('Format'), {target: {value: 'json'}});
  const option = await screen.findByRole('option', {name: /1\.0\.0/});
  fireEvent.change(screen.getByLabelText('Load an existing template'), {
    target: {value: option.getAttribute('value')},
  });
  await waitFor(() =>
    expect((screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value).toContain('"schema": 2'),
  );
  expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('json');
});

it('discards a load whose format changed while it was pending', async () => {
  let resolveTemplate: ((detail: TemplateDetail) => void) | undefined;
  client.listTemplates.mockResolvedValueOnce([summary()]);
  client.getTemplate.mockImplementationOnce(
    () => new Promise<TemplateDetail>((resolve) => {
      resolveTemplate = resolve;
    }),
  );
  render(<TemplateAuthoring client={client} />);
  const option = await screen.findByRole('option', {name: /1\.0\.0/});
  const load = screen.getByLabelText('Load an existing template');
  fireEvent.change(load, {target: {value: option.getAttribute('value')}});
  fireEvent.change(screen.getByLabelText('Format'), {target: {value: 'json'}});
  resolveTemplate?.({
    templateId: 't', version: '1.0.0', scope: 'bucket', label: 'T', manifest: {schema: 2},
  });
  await waitFor(() => expect(load).not.toBeDisabled());
  expect((screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value).toBe('');
  expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('json');
});
```

- [ ] **Step 2: Run the load tests to verify they fail**

Run: `npm test -w flowdoc-template-authoring -- src/TemplateAuthoring.test.tsx -t "loads an existing template"`

Expected: the YAML-default test FAILS because the source contains `"schema": 2`; the JSON-selected test fails because the format is forced to `json`/the source is JSON. (The format-change test may already pass; keep it.)

- [ ] **Step 3: Implement the format-preserving load**

In `TemplateAuthoring.tsx`:

- Import `manifestToYaml` from `./yaml.js`.
- Add a module-level helper:

```ts
function renderManifest(manifest: unknown, format: TemplateSourceFormat): string {
  return format === 'yaml' ? manifestToYaml(manifest) : JSON.stringify(manifest, null, 2);
}
```

- In `handleLoadExisting`, replace `setSource(JSON.stringify(detail.manifest, null, 2)); setFormat('json');` with:

```ts
setSource(renderManifest(detail.manifest, format));
```

Do not call `setFormat` there. Keep the generation check, `invalidate()`, and `setLoadKey`.

- [ ] **Step 4: Run the load tests to verify they pass**

Run: `npm test -w flowdoc-template-authoring -- src/TemplateAuthoring.test.tsx -t "loads an existing template"`

Expected: all three load tests PASS.

- [ ] **Step 5: Write the failing conversion tests**

Append these tests to `TemplateAuthoring.test.tsx`:

```ts
it('disables conversion until the source validates', async () => {
  render(<TemplateAuthoring client={client} />);
  const convert = screen.getByRole('button', {name: 'Convert to JSON'});
  expect(convert).toBeDisabled();
});

it('converts a validated manifest to JSON and back, re-validating each time', async () => {
  render(<TemplateAuthoring client={client} />);
  fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  await screen.findByText('test-policy');

  fireEvent.click(screen.getByRole('button', {name: 'Convert to JSON'}));
  await waitFor(() =>
    expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('json'),
  );
  const source = screen.getByLabelText('Manifest source') as HTMLTextAreaElement;
  expect(source.value).toContain('"schema": 1');
  expect(client.validateTemplateSource).toHaveBeenLastCalledWith({
    source: expect.stringContaining('"schema": 1'),
    format: 'json',
  });
  await waitFor(() =>
    expect(screen.getByRole('button', {name: 'Publish'})).not.toBeDisabled(),
  );

  fireEvent.click(screen.getByRole('button', {name: 'Convert to YAML'}));
  await waitFor(() =>
    expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('yaml'),
  );
  expect(source.value).toContain('schema: 1');
  expect(client.validateTemplateSource).toHaveBeenLastCalledWith({
    source: expect.stringContaining('schema: 1'),
    format: 'yaml',
  });
});

it('keeps Publish disabled when a conversion\'s re-validation fails', async () => {
  render(<TemplateAuthoring client={client} />);
  fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  await screen.findByText('test-policy');

  // Queue the failure for the conversion's re-validation, after the initial
  // validation has consumed the default successful mock.
  client.validateTemplateSource.mockResolvedValueOnce({
    valid: false,
    errors: [{path: '$.id', message: 'id is required'}],
  });
  fireEvent.click(screen.getByRole('button', {name: 'Convert to JSON'}));
  expect(await screen.findByText(/not valid yet/i)).toBeTruthy();
  expect(screen.getByText('$.id')).toBeTruthy();
  expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
});

it('drops a conversion re-validation that resolves after the source changes', async () => {
  let resolveValidation: ((result: TemplateValidationResult) => void) | undefined;
  render(<TemplateAuthoring client={client} />);
  fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  await screen.findByText('test-policy');

  client.validateTemplateSource.mockImplementationOnce(
    () => new Promise<TemplateValidationResult>((resolve) => {
      resolveValidation = resolve;
    }),
  );
  fireEvent.click(screen.getByRole('button', {name: 'Convert to JSON'}));
  const source = screen.getByLabelText('Manifest source') as HTMLTextAreaElement;
  fireEvent.change(source, {target: {value: 'newer author edits'}});
  resolveValidation?.({
    valid: true,
    manifest: {schema: 1, id: 'stale', version: '1.0.0', label: 'Stale'},
    manifestHash: 'stale-hash',
  });
  await waitFor(() =>
    expect(screen.getByRole('button', {name: 'Validate'})).not.toBeDisabled(),
  );
  expect(source.value).toBe('newer author edits');
  expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
  expect(screen.queryByText('stale')).toBeNull();
});
```

- [ ] **Step 6: Run the conversion tests to verify they fail**

Run: `npm test -w flowdoc-template-authoring -- src/TemplateAuthoring.test.tsx -t "convert"`

Expected: FAIL because no `Convert to JSON`/`Convert to YAML` button exists.

- [ ] **Step 7: Implement validation reuse and conversion**

In `TemplateAuthoring.tsx`:

- Extract the body of `handleValidate` into:

```ts
const runValidation = async (
  sourceText: string,
  sourceFormat: TemplateSourceFormat,
): Promise<void> => {
  const generation = validateGeneration.current;
  setValidating(true);
  setValidation('validating');
  setError(null);
  try {
    const result = await client.validateTemplateSource(
      validateBody({source: sourceText, format: sourceFormat}),
    );
    if (generation !== validateGeneration.current) return;
    if (result.valid) {
      setValidation('valid');
      setValidated({manifest: result.manifest, manifestHash: result.manifestHash});
    } else {
      setValidation('invalid');
      setValidated(null);
      setError({kind: 'errors', errors: result.errors});
    }
  } catch (caught) {
    if (generation !== validateGeneration.current) return;
    setValidation('idle');
    setValidated(null);
    setError({kind: 'message', message: describePublishError(caught)});
  } finally {
    setValidating(false);
  }
};

const handleValidate = (): void => {
  void runValidation(source, format);
};
```

Keep the existing generation/finally behavior exactly; do not add a second validation path.

- Add:

```ts
const handleConvert = (): void => {
  if (
    validated === null ||
    validation !== 'valid' ||
    validating ||
    loading ||
    publish === 'publishing'
  ) {
    return;
  }
  const target: TemplateSourceFormat = format === 'yaml' ? 'json' : 'yaml';
  const text = renderManifest(validated.manifest, target);
  setSource(text);
  setFormat(target);
  invalidate();
  void runValidation(text, target);
};
```

- In the actions row, after `Publish` and before `Back`, add:

```tsx
<button
  type="button"
  className="fta-button"
  onClick={handleConvert}
  disabled={validating || loading || publishing || validation !== 'valid'}
  title={validation === 'valid' ? undefined : 'Validate the source before converting.'}
>
  {format === 'yaml' ? 'Convert to JSON' : 'Convert to YAML'}
</button>
```

`publishing` in the JSX is the existing derived boolean (`publish === 'publishing'`, declared near `dialogOpen`). Do not add new CSS.

- [ ] **Step 8: Run the focused component tests to verify they pass**

Run: `npm test -w flowdoc-template-authoring -- src/TemplateAuthoring.test.tsx`

Expected: all component tests PASS, including the existing stale-load and stale-validation races.

- [ ] **Step 9: Update the package README and the main design doc**

In `packages/template-authoring/README.md`, add a short `## Formats and conversion` section (after the Quick start, before the HTTP client options):

- Existing templates load in the currently selected format; YAML is the default.
- After a successful validation, `Convert to YAML` / `Convert to JSON` rewrites the source from the server-normalized manifest and re-validates it.
- Conversion is canonical: comments and hand-written formatting are not preserved because the registry stores the normalized manifest.
- The package still has zero runtime dependencies; the internal YAML emitter only emits, and parsing/validation stay on the server.

In `docs/superpowers/specs/2026-12-09-template-authoring-design.md`:

- Change the non-goal bullet at line 55 to keep the parser/code-editor ban but note that the emitter restriction is superseded by `2026-12-09-template-authoring-yaml-design.md`; parsing and validation stay server-side.
- In the load-existing step, replace "inserts its manifest as pretty JSON, and switches the format to JSON" with "inserts its manifest in the currently selected format (YAML by default)".
- In the Actions step, add that a Convert to YAML/JSON action rewrites the validated source and re-validates it.

- [ ] **Step 10: Run the full package verification**

Run:

```bash
npm test -w flowdoc-template-authoring
npm run typecheck -w flowdoc-template-authoring
npm run build -w flowdoc-template-authoring
```

Expected: all pass; the build emits `dist/index.js`, `dist/index.d.ts`, and `dist/index.css`.

- [ ] **Step 11: Verify the published package is still dependency-free**

Run:

```bash
npm pack -w flowdoc-template-authoring --dry-run
```

Expected: the tarball contains only `package.json`, `README.md`, `LICENSE`, and `dist/*` (no `src/`, no tests). `dist/index.js` contains no `from "yaml"`/`from 'yaml'` and no `require("yaml")`. `package.json` has `dependencies` absent/empty and only `react` as a peer.

Also run these checks and expect both to print nothing / exit 0:

```bash
node -e "const p=require('./packages/template-authoring/package.json'); if (p.dependencies && Object.keys(p.dependencies).length) { console.error(p.dependencies); process.exit(1); }"
grep -R -n -E "from ['\"]yaml|require\(['\"]yaml" packages/template-authoring/dist || true
```

- [ ] **Step 12: Verify both consuming apps**

Run:

```bash
npm test -w @lexical-collab/web
npm test -w @flowdoc/app-web
npm run typecheck -w @lexical-collab/web
npm run typecheck -w @flowdoc/app-web
```

Expected: all pass. No app source changes are needed; both consume the rebuilt package.

- [ ] **Step 13: Commit**

```bash
git add packages/template-authoring/src/TemplateAuthoring.tsx \
  packages/template-authoring/src/TemplateAuthoring.test.tsx \
  packages/template-authoring/README.md \
  docs/superpowers/specs/2026-12-09-template-authoring-design.md
git commit -m "feat(template-authoring): load templates as YAML and convert formats"
```
