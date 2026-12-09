# flowdoc-template-authoring

A React toolkit for authoring, validating, and publishing FlowDoc templates.
It owns the authoring workflow — source editor, live manifest preview, and
publish confirmation — and nothing else. Your app owns routing, identity, and
the transport used to reach the FlowDoc server.

> **Status:** `0.1.0`, the first public release, assembled task by task on the
> template-authoring branch. This module set ships the types, the
> `TemplateAuthoringHttpError` envelope, and the preview model; the
> `TemplateAuthoring` component and the bundled `createHttpTemplateAuthoringClient`
> fetch adapter complete the `0.1.0` surface.

## Install

```bash
npm install flowdoc-template-authoring react react-dom
```

React 18 or newer is a peer dependency. The package is ESM-only and ships its
CSS; the default import includes the styles, and `flowdoc-template-authoring/styles.css`
is exported for bundlers that need the explicit path. The source editor brings
runtime dependencies (CodeMirror 6 plus its JSON-Schema extension); `npm install`
installs them with the package, and React stays a peer.

You also need a running FlowDoc server whose registry routes are reachable:

```bash
# In the FlowDoc repository
npm run dev:server
```

## Quick start

Render the authoring surface against the bundled fetch adapter:

```tsx
import {TemplateAuthoring, createHttpTemplateAuthoringClient} from 'flowdoc-template-authoring';

const client = createHttpTemplateAuthoringClient({
  baseUrl: 'https://flowdoc.example.com',
  headers: () => ({Authorization: `Bearer ${token}`}),
});

export function TemplateAuthoringScreen() {
  return (
    <TemplateAuthoring
      client={client}
      initialBucket="acme"
      onPublished={(published) => console.log(published.templateId, published.version)}
      onBack={() => history.back()}
    />
  );
}
```

The host owns identity and routing: it decides which token reaches the server,
which bucket the page opens on, and where **Back** and a successful publish
navigate. The component never reads configuration beyond the injected
`TemplateAuthoringClient`.

## Source editor

### Layout

The component renders a two-column workspace with a controls rail beside the
source editor. Give it a definite-height flex parent so the editor can fill the
page; below approximately 60rem, the workspace stacks with an approximately
60vh-tall editor.

The manifest source is edited in a CodeMirror 6 editor with:

- YAML and JSON syntax highlighting, line numbers, code folding, search,
  bracket matching, and undo/redo.
- Schema-aware completion, inline checks, and hover, driven by a
  package-local JSON Schema of the manifest input. In YAML, completion
  follows the cursor into nested keys, sequence items, and enum values —
  Ctrl+Space opens it on a blank nested line — and each field's description
  appears both in the completion panel and on hover. Advisory errors show
  as squiggles under the source and as markers in the editor gutter.
- A keyboard model that avoids traps: Tab moves focus out of the editor,
  Ctrl/Cmd+Space opens completion, and Escape closes it. On macOS, Cmd+Space
  is bound but the system may reserve it for Spotlight, so Ctrl+Space is the
  combination that always works. Indentation comes from typed spaces; Enter
  keeps the current line's leading whitespace where the language provides
  indent rules, and YAML mappings are not auto-indented.

Inline suggestions and checks are **advisory**: they never gate publishing.
The server's **Validate** action is authoritative, and Publish stays disabled
until the current source has a successful server validation.

To keep the editor responsive near the size cap, inline assistance switches off
above 128 KiB of source; the 256 KiB maximum source size is unchanged.

CodeMirror 6 and its JSON-Schema extension are runtime dependencies of this
package; React remains a peer dependency. If the authoring page is one route of
a larger app, lazy-load that route (for example with `React.lazy` and
`Suspense`) so the editor stays out of the main bundle.

## Formats and conversion

- Existing templates load in the currently selected format; YAML is the
  default.
- After a successful validation, **Convert to YAML** / **Convert to JSON**
  rewrites the source from the server-normalized manifest and re-validates it.
- Conversion is canonical: comments and hand-written formatting are not
  preserved because the registry stores the normalized manifest.
- Manifest parsing, normalization, and validation stay on the server; the
  editor's syntax/schema tooling parses locally only for highlighting and
  advisory diagnostics.

## Starter manifest

The editor authors schema-1 tree manifests. A minimal starter looks like this:

```yaml
schema: 1
kind: tree
id: acme/policy
version: 1.0.0
defaultLocale: en
label:
  en: Policy
workflow:
  id: flowdoc/single-review
  version: 1
authoring:
  presence: optional
  removal: subtree
  addChildren: any
  minChildren: 0
  maxChildren: null
  renamable: true
  movable:
    reorder: true
    reparent: true
acl:
  owner:
    label:
      en: Owner
    capabilities: [read, comment, edit, review, manage_tree]
sectionTypes:
  overview:
    label:
      en: Overview
    content:
      kind: document
    review: required
    blocks:
      - key: summary
        type: paragraph
        label:
          en: Summary
        required: true
        instructions:
          en: Write a short summary of the policy.
    checks:
      - id: summary-filled
        kind: block_filled
        block: summary
        message: Fill in the summary before submitting.
tree:
  root:
    key: root
    type: overview
    label:
      en: Policy
    authoring:
      presence: required
      removal: forbid
      addChildren: any
      minChildren: 0
      maxChildren: null
      renamable: true
      movable:
        reorder: false
        reparent: false
    children: []
```

Blocks and checks belong to `sectionTypes`; the `tree` is a root-first
placement graph. Schema 2/3 document manifests are not authored here.

## HTTP client options

Every option of `createHttpTemplateAuthoringClient` is optional; the defaults
work for a same-origin app with cookie sessions:

| Option | Default | Purpose |
| --- | --- | --- |
| `baseUrl` | `''` (same origin) | Point at a separate API host; trailing slashes are trimmed |
| `headers` | – | A function returning extra headers, e.g. `` () => ({Authorization: `Bearer ${token}`}) `` |
| `credentials` | `'same-origin'` | Any `RequestCredentials`, e.g. `'include'` for cross-site cookies |
| `fetch` | `globalThis.fetch` | Swap the transport, e.g. in tests |

## The client contract

The UI is rendered against a `TemplateAuthoringClient`; the host injects the
implementation (and its authentication) so the package stays transport-free.

```ts
export type TemplateAuthoringClient = {
  listBuckets(): Promise<BucketSummary[]>;
  listTemplates(bucket?: string): Promise<TemplateSummary[]>;
  getTemplate(id: string, version: string): Promise<TemplateDetail>;
  validateTemplateSource(input: {source: string; format: TemplateSourceFormat}): Promise<TemplateValidationResult>;
  publishTemplateSource(input: {source: string; format: TemplateSourceFormat; scope: TemplateScope; bucket?: string}): Promise<PublishedTemplate>;
};
```

The bundled `createHttpTemplateAuthoringClient` adapter maps the contract to
these server endpoints:

| Method | Endpoint | Notes |
| --- | --- | --- |
| `validateTemplateSource` | `POST /api/templates/validate` | `200` with `{valid: true, manifest, manifestHash}` or `{valid: false, errors}` |
| `publishTemplateSource` | `POST /api/templates` | `201` with the published record; `422` carries `details.errors` |
| `listTemplates` | `GET /api/templates` | Optional `?bucket=` filter |
| `getTemplate` | `GET /api/templates/:id/versions/:version` | Exact id + SemVer |
| `listBuckets` | `GET /api/buckets` | Returns the `buckets` envelope as an array |

A custom injected `TemplateAuthoringClient` owns transport for all five methods
and need not use these routes; the component itself never calls an endpoint
directly. The bundled adapter and a custom client are interchangeable at the
component's `client` prop.

Non-2xx responses surface as `TemplateAuthoringHttpError` with `status`, the
registry `code`, the raw `body`, and the server's `details.errors` already
extracted.

## Model helpers

```ts
import {
  authoringBody,
  describePublishError,
  formatValidationErrors,
  summarizeManifest,
  validateBody,
} from 'flowdoc-template-authoring';
```

- `validateBody({source, format})` — the exact validate request body.
- `authoringBody({source, format, scope, bucket})` — the publish request body;
  deployment scope omits `bucket` because the server rejects it there.
- `summarizeManifest(manifest)` — a defensive, render-ready digest of a
  validated schema-1 tree manifest: section types with their owned blocks,
  checks, and review mode; the ACL role matrix; and a root-first placement
  outline (depth and required/optional per placement, with the always-present
  root excluded from the counts). Schema 2/3 documents and unknown input
  degrade to `kind: 'unknown'` with empty values and never throw.
- `formatValidationErrors(errors)` — `$.path: message` per line; root-path
  errors keep just the message.
- `describePublishError(error)` — actionable copy for publish failures:
  expired sessions (401), the service-token/bucket-wide-owner rule (403), the
  two distinct 409 codes, rejected source (attached validation errors), and
  the underlying message for anything else.

## Styling

The component tree uses `fta-`-prefixed classes and packages its stylesheet.
Import `flowdoc-template-authoring/styles.css` only if your bundler does not
honor the package's CSS import; the package marks CSS as a side effect so it
survives tree-shaking.

## Compatibility

- ESM only (`"type": "module"`), TypeScript declarations included.
- React 18+ as a peer dependency; CodeMirror 6 and its JSON-Schema extension
  are runtime dependencies.
- Browser-only; the client contract is the only way it talks to a server.

## Versioning

The package follows SemVer independently of the `flowdoc` editor package and
the server. While the major version is `0`, a minor release may contain
breaking changes; read the release notes before upgrading.

## Development

```bash
npm run build -w flowdoc-template-authoring
npm run typecheck -w flowdoc-template-authoring
npm test -w flowdoc-template-authoring
```

## License

MIT. See `LICENSE` in this package.
