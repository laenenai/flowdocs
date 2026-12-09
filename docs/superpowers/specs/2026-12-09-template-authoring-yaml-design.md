# Template authoring: readable YAML and format conversion

Date: 2026-12-09
Status: awaiting approval
Supersedes: the load-existing-template behavior and the YAML-emitter non-goal in
`2026-12-09-template-authoring-design.md`

## Intent

Existing templates are loaded into the editor as pretty JSON and the format is
forced to JSON. The first authors are engineers/ops who read and write YAML, so
that screen is hard to scan. Loading should preserve the author's chosen format
(YAML by default), and the editor should be able to rewrite the source between
YAML and JSON.

## Goals

- Loading an existing template renders it in the currently selected format
  (`yaml` by default), not always JSON.
- A conversion action rewrites the source between YAML and JSON.
- The server remains the authority for manifest parsing, normalization, and
  validation; the browser emits YAML for display and conversion. The later
  CodeMirror editor's syntax/schema tooling parses locally for highlighting
  and advisory diagnostics only.
- Both the sandbox and the Go showcase get the behavior through
  `flowdoc-template-authoring`; no app-specific changes.
- Keep the YAML work itself dependency-free; the package's overall
  runtime-dependency posture is set by the later CodeMirror editor design
  ([`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md)).
  The YAML behavior described here is unchanged.

## Non-goals

- Using a client parser as the validation or conversion authority. YAML→JSON
  goes through the server's normalized manifest; the CodeMirror editor's
  syntax/schema tooling may parse locally for highlighting and advisory
  diagnostics, but it never gates publish.
- Preserving comments or the original hand-written source. The registry stores
  only the normalized manifest; the original source is not available.
- Converting half-typed or unvalidated text. Conversion is from a manifest the
  server has already validated.
- Server or API changes.
- Preserving key order other than the manifest object's insertion order.

## Approach

Chosen: a small YAML emitter in the package, with conversion driven by the
validated normalized manifest.

- JSON→YAML: `manifestToYaml(manifest)`.
- YAML→JSON: `JSON.stringify(manifest, null, 2)`.
- Load existing: serialize `getTemplate(...).manifest` in the author's selected
  format (YAML by default) instead of forcing JSON.
- Convert action: enabled only after a successful validation; it rewrites the
  source from `validated.manifest`, switches the format, then immediately
  re-validates the new text so Publish is always gated on a validation of the
  exact current source.

Dependency decision:

- `yaml@^2.9.1` (the library the server already uses) is added as a
  **devDependency only**, for round-trip tests of the emitter. It is excluded
  from the published tarball; the package's runtime dependencies are now set
  by the later CodeMirror editor design
  ([`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md)).
- This deliberately relaxes the original design's non-goal "a YAML
  parser/emitter or a code-editor package in the browser bundle". Only a small
  emitter is added; parsing and validation stay server-side. The user approved
  this trade-off when choosing this option.

## Behavior

1. **Load an existing template**
   - Render the fetched manifest as YAML when `format === 'yaml'` (the default),
     or as pretty JSON when `format === 'json'`.
   - Do not change the format selection; the author's choice wins.
   - Reset validation as today and keep the "change id/version" hint.
2. **Convert**
   - One secondary action in the action row. When the current format is YAML the
     label is `Convert to JSON`; when it is JSON the label is `Convert to YAML`.
   - Disabled unless the current source has a successful validation and no other
     operation is busy. A title explains "Validate the source before
     converting."
   - On click: capture the manifest, rewrite the source in the target format,
     set the format, clear any stale error/published banner, and re-run
     validation on the new text using the existing generation discipline.
   - If re-validation fails, the normal invalid/error UI appears and Publish
     stays disabled.
3. Validate, Publish, preview, and dialog behavior are otherwise unchanged.

## Emitter contract

`manifestToYaml(value: unknown): string`, internal to the package.

- Input: a JSON-compatible normalized manifest (plain objects, arrays, strings,
  finite numbers, booleans, `null`).
- Output: block-style YAML, two-space indentation, one trailing newline.
- Object keys are plain when unambiguous, otherwise double-quoted.
- String values are plain only when unambiguous (not boolean/number/null-like,
  no leading indicator characters, no `: ` or ` #`, no leading/trailing
  whitespace); otherwise double-quoted JSON escaping, which is valid YAML.
- Multi-line strings use a literal block scalar when safe, otherwise a
  double-quoted scalar.
- Empty objects/arrays are inline (`{}`, `[]`).
- Deterministic: preserves object insertion order and depends only on the input.
- Total for JSON-compatible input; it must never throw for server data.

## Testing

- Emitter unit tests plus round-trip tests: `yaml.parse(manifestToYaml(m))`
  deep-equals `m` for schema 1, 2, and 3 fixtures and for hostile strings
  (quotes, colons, hashes, newlines, unicode, reserved words).
- Component tests:
  - loads an existing template as YAML by default and keeps `Format = yaml`;
  - loads as pretty JSON when the author selected JSON;
  - converts JSON→YAML and YAML→JSON, switching the format and re-validating;
  - conversion is disabled before validation;
  - a failed re-validation keeps Publish disabled;
  - the existing stale-load and stale-validation races still pass.
- Package tests, typecheck, build, and `npm pack --dry-run` (the tarball still
  has no `yaml`; its runtime dependencies come from the later CodeMirror editor
  design, see
  [`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md)).
- Sandbox and Go showcase suites still pass (shared component change only).

## Docs and release

- Package README: describe load-in-selected-format and the conversion action.
- Update the main design doc's load step and record this superseding note.
- No OpenAPI or server docs.
- The package is still unpublished at `0.1.0`; keep that version. If it had
  already been released, this would be a minor bump.

## Risks

- Emitter edge cases: mitigated by conservative quoting and round-trip tests
  against the same parser version the server uses.
- One extra validation request per conversion: acceptable; it keeps the
  Publish-only-after-validation invariant exact.
- Relaxing the original non-goal: recorded above; no runtime dependency and no
  client parser are added.
