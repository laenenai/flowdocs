# FlowDoc Import/Export Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a versioned `.flowdoc` ZIP format with `content` and `archive` profiles, HTTP export/multipart import, MCP tools, validation, auditing, and tests.

**Architecture:** Pure format modules under `packages/server/src/flowdoc/` build, parse, validate, and remap a `SerializedEditorState` plus comments, history, and image bytes. Thin service modules read/write Postgres and object storage. A separate `flowdoc-routes.ts` mounts the HTTP surface so `api.ts` changes stay small. MCP stays a thin HTTP client.

**Tech Stack:** Node 22, TypeScript, Express 5, `yauzl`/`yazl` for ZIP, `multer` for multipart, `sharp` for image validation, Vitest, Postgres, Hocuspocus/Yjs, MCP SDK.

**Spec:** `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`

**Binding review resolutions:** `docs/superpowers/reviews/2026-12-05-flowdoc-format-review.md`.
That document overrides this plan where they conflict: migration-based audit
schema, 17 MCP tools, staging/atomic import, failure-path audit, export
snapshot consistency, concurrency limits, stricter ZIP/content validation,
idempotency, and the revised error codes. Read it before Task 1.

**Approved decisions (binding):** The product owner approved D1–D7 on
2026-12-05; the review document records the full text. These decisions bind
this plan exactly like the review resolutions above.

- **D1 — Export authorization.** `archive` export (and therefore any history
  export) requires the document `owner` capability; `content` export requires
  `read`. This is the v1 authorization model — a deliberate privacy gate on
  comment, asset, and history egress. Task 13 enforces it at the route.
- **D2 — Plaintext archives in v1.** Accepted with audit, `Cache-Control:
  no-store`, `X-Content-Type-Options: nosniff`, `Content-Disposition:
  attachment`, and a documented DLP warning. Encrypted archives are a later
  addition. Task 13 sets the headers; Task 15 documents the warning.
- **D3 — Export ceiling.** `FLOWDOC_EXPORT_MAX_BYTES`, default 250 MiB
  (262,144,000 bytes), independent of the 100 MiB import cap. Preflight from
  metadata before decrypt/build; a 413 names the env knob. Image-heavy
  documents above the ceiling are not backup-able until streaming export. The
  knob is added in **Task 11**, not Task 1.
- **D4 — History truncation.** A document with more than 200 versions exports
  the latest 200, re-indexed contiguously from 0, with `historyTruncated:
  true` and a warning. `includeHistory=false` always works. Never fail the
  whole export over version count and never truncate silently. Tasks 5 and 11
  implement it.
- **D5 — Restore semantics.** Document-id rotation on restore is accepted in
  v1. `replace` (same key, new id, closes connections like move) goes on the
  v1.1 roadmap and stays rejected in v1 with `UnsupportedImportMode`.
- **D6 — Audit retention and alerting.** Retention default 365 days; the alert
  destination is the existing operations/on-call channel once configured.
  Recorded as an operational TODO in Task 15's runbook — not a code task.
- **D7 — Quotas and recovery targets.** Import 10/hour/actor and export
  30/hour/actor, enforced with 429 and `Retry-After` in Task 13; RPO 24h,
  RTO 4h. Revisit after load testing. Task 15's runbook records the quotas,
  RPO/RTO, and restore drill cadence.

## Global Constraints

- Format name: `flowdoc`; `formatVersion: 1`; profiles exactly `content` and `archive`.
- `document.json` is a pure Lexical `SerializedEditorState`; no FlowDoc metadata in it.
- `manifest.json` carries format/version/profile/source/revision/lexicalVersion/features/assets/comments/history/checksums.
- Import mode is `new` only in v1. `replace` and `merge` return 400 `UnsupportedImportMode`.
- Preserve block ids exactly. Generate new document, asset, thread, and reply ids.
- `content` strips all `$ .markIds`; `archive` preserves them and remaps them.
- History export is opt-in with `includeHistory=true`, default false; archive only.
- Export uses the latest history version after flushing pending history, else the stored snapshot.
- Host anchor refs are opaque: validate length/shape, never resolve, keep label fallback on import.
- Images are validated with `processImage`, re-encoded, and stored with new ids and new per-object DEKs.
- ZIP limits: 100 MiB upload (hard cap 250 MiB), 600 entries, 250 MiB total uncompressed, 100 MiB per entry, 200:1 compression ratio.
- Export ceiling: `FLOWDOC_EXPORT_MAX_BYTES`, default 250 MiB (262,144,000), independent of the import cap. Preflight before decrypt/build; the 413 names the knob. Added in Task 11.
- JSON limits: manifest 256 KiB; document 20 MiB; comments 20 MiB; history 100 MiB; 100,000 nodes; depth 100.
- Asset limits: 200 assets; existing `ASSET_MAX_BYTES` (10 MiB default) and `ASSET_MAX_PIXELS` (40,000,000 default).
- Comment limits: 2,000 threads; 100 replies/thread; body 5,000; quote 2,000; author name 80; author id 200; color 32.
- History limits: 200 versions; timestamps ISO 8601; future timestamps clamped to now with a warning. Exports with more than 200 versions truncate to the latest 200, re-indexed from 0, with `historyTruncated: true` and a warning (D4); they never fail over version count.
- Link rules: allow `http`, `https`, `mailto`, `tel`, and relative `#`, `/`, `?`, `./`, `../`; reject everything else and hrefs over 2,048 characters.
- Host anchor limits: type 256, ref 4,096, label 4,096, no control characters, display `inline|block`.
- Format errors are 422; request errors 400; conflicts 409; size 413; media 415; out-of-scope 403/404.
- Export requires the document `owner` capability for `archive` (the default
  profile, and any history export) and `read` for `content`. Import requires
  bucket/prefix `write` with no `doc` claim.
- Both operations write a `flowdoc_transfers` audit row before responding.
- No React or web-app changes in v1.
- Sequence after the buckets/keys and migrations slice. Do not branch from a tree with flat `/api/documents` creation.
- Node >= 22. Do not add native dependencies.

## Review Focus

1. **Existing destination key.** An import to a key that already exists must return 409 `KeyAlreadyExists` and create no document, asset rows, storage objects, comments, or history. Test in Task 12; route mapping in Task 13.
2. **Unknown optional feature / unknown `$` state.** A manifest that declares an optional feature v1 does not know, or a node with extra `$` keys, must import with a warning and preserve the state, not fail or drop it. Test in Tasks 4 and 7.
3. **Orphan comment marks and threads.** Archive content may reference a thread that is not in `comments.json`, or a thread may have no mark. Import must warn, keep the valid mark/thread, and never fail the whole document. Test in Task 8.
4. **Empty, truncated, or duplicate-part uploads.** An empty ZIP, a truncated ZIP, and a multipart request with two `file` parts must fail cleanly with 400/413 and no writes. Test in Tasks 2 and 13.
5. **Rollback after a storage failure.** If asset 2 fails to upload after asset 1 and the document row succeed, the import must delete asset 1, its ciphertext, and the document row; nothing half-imported may remain visible. Test in Task 12.

---

## Prerequisites (resolve before Task 1)

- The buckets/keys slice is merged. Its bucket routes, scope helpers, bucket-aware document creation, and key allocation exist.
- `HttpError` carries an optional `code` field, or Task 1 adds it and the API error handler emits `{error, code}`. Reuse the buckets slice's error shape; do not create a parallel one.
- Record the exact names of the bucket-slice helpers in a short note at the top of this plan:
  - bucket write authorization used by `POST /api/buckets/:bucket/documents`
  - key allocation used by the same route
  - bucket-aware document creation (`createDocumentAtKey` or extended `createDocumentRecord`)
  - migration location (`initSchema` or a migrations directory)
- Add server dependencies (Task 2/13): `yauzl`, `yazl`, `multer`, plus `@types/yauzl`, `@types/yazl`, `@types/multer`.
- Use an isolated worktree created with `superpowers:using-git-worktrees`. Do not touch the buckets/migrations worktree.

## File Structure

```text
packages/server/src/flowdoc/
  types.ts          shared format types and constants
  limits.ts         env-backed limits
  errors.ts         FlowdocError and codes
  zip.ts            safe yauzl/yazl wrapper
  manifest.ts       manifest build/parse/validate
  document.ts       node registry, state validation, mark strip, reference remap
  comments.ts       comments file validate/remap
  history.ts        history file validate/remap
  build.ts          pure export builder
  parse.ts          pure import parser
  plan.ts           pure import id/remap plan
  audit-db.ts       flowdoc_transfers DDL and insert
  export-service.ts DB -> build
  import-service.ts parse -> plan -> persist -> rollback
  *.test.ts         co-located Vitest tests
packages/server/src/flowdoc-routes.ts
packages/server/src/flowdoc-routes.test.ts
```

Files changed outside the module:

- `packages/server/src/env.ts`, `.env.example` — FlowDoc limits.
- `packages/server/src/db.ts` — audit DDL call.
- `packages/server/src/assets.ts` — `storeProcessedAsset`.
- `packages/server/src/comments-db.ts` — `insertImportedCommentThreads`.
- `packages/server/src/history-db.ts` — `getLatestVersion`, `listVersionStates`, `insertVersionAt`.
- `packages/server/src/seed.ts` — `createYStateFromJSON`.
- `packages/server/src/api.ts` — one `mountFlowdocRoutes` call.
- `packages/server/src/openapi.test.ts` — scan both route modules.
- `packages/server/src/docs-http.test.ts` — MCP count 17.
- `packages/mcp/src/api.ts`, `packages/mcp/src/server.ts`, `packages/mcp/src/mcp-docs.test.ts`.
- `docs/openapi.json`, `docs/API.md`, `docs/mcp-tools.json`, `README.md`, `docs/embedding-guide.html`, `docs/DECISION_LOG.md`.
- `scripts/flowdoc-smoke.mjs`, root `package.json` script `smoke:flowdoc`, `scripts/mcp-smoke.mjs` count.

---

### Task 1: Format types, limits, and errors

**Files:**
- Create: `packages/server/src/flowdoc/types.ts`, `packages/server/src/flowdoc/limits.ts`, `packages/server/src/flowdoc/errors.ts`
- Modify: `packages/server/src/env.ts`, `.env.example`
- Test: `packages/server/src/flowdoc/limits.test.ts`, `packages/server/src/flowdoc/errors.test.ts`

**Interfaces:**
- Consumes: `AssetMimeType` from `../assets-types.js`; `HttpError` from `../types.js`.
- Produces:
  - `FLOWDOC_FORMAT`, `FLOWDOC_FORMAT_VERSION`, file-name constants.
  - `FlowdocProfile`, `FlowdocManifest`, `FlowdocSource`, `FlowdocAssetEntry`, `FlowdocFeatureName`, `FlowdocComment*`, `FlowdocHistory*`, `ParsedFlowdoc`, `ParsedFlowdocAsset`, `ImportPlan`.
  - `FlowdocLimits`, `readFlowdocLimits(env?: NodeJS.ProcessEnv): FlowdocLimits`.
  - `FlowdocErrorCode`, `FlowdocError extends HttpError`.

- [ ] **Step 1: Write the failing limits test**

```ts
// packages/server/src/flowdoc/limits.test.ts
import {describe, expect, it} from 'vitest';
import {readFlowdocLimits} from './limits.js';

describe('readFlowdocLimits', () => {
  it('uses the documented defaults', () => {
    const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
    expect(limits.maxBytes).toBe(104_857_600);
    expect(limits.maxEntries).toBe(600);
    expect(limits.maxTotalUncompressedBytes).toBe(262_144_000);
    expect(limits.maxAssets).toBe(200);
    expect(limits.maxHistoryVersions).toBe(200);
    expect(limits.maxCompressionRatio).toBe(200);
  });

  it('reads overrides and rejects values above the hard cap', () => {
    expect(
      readFlowdocLimits({FLOWDOC_MAX_BYTES: '2048'} as NodeJS.ProcessEnv)
        .maxBytes,
    ).toBe(2048);
    expect(() =>
      readFlowdocLimits({FLOWDOC_MAX_BYTES: '999999999'} as NodeJS.ProcessEnv),
    ).toThrow(/FLOWDOC_MAX_BYTES/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/limits.test.ts`
Expected: FAIL with "Cannot find module './limits.js'".

- [ ] **Step 3: Implement the types, limits, and errors**

`limits.ts` exports `FlowdocLimits` with exactly: `maxBytes`, `maxEntries`, `maxTotalUncompressedBytes`, `maxEntryBytes`, `maxDocumentBytes`, `maxManifestBytes`, `maxCommentsBytes`, `maxHistoryBytes`, `maxAssets`, `maxCommentThreads`, `maxRepliesPerThread`, `maxHistoryVersions`, `maxDocumentNodes`, `maxDocumentDepth`, `maxCompressionRatio`. Read the `FLOWDOC_*` env names with the defaults above; reject values above the hard caps (`FLOWDOC_MAX_BYTES` 262,144,000; `FLOWDOC_MAX_TOTAL_UNCOMPRESSED_BYTES` 524,288,000). Add the same names to `.env.example` with comments.

`types.ts` defines the manifest, source, asset, comment, history, parsed, and plan types exactly as the spec's Schemas section shows. `ImportPlan` is:

```ts
export type ImportPlan = {
  documentId: string;
  title: string;
  document: SerializedEditorState;
  assets: Array<{sourceId: string; newId: string; processed: ProcessedImage}>;
  comments: FlowdocCommentsFile | null;
  history: FlowdocHistoryFile | null;
  warnings: string[];
};
```

`errors.ts`:

```ts
export type FlowdocErrorCode =
  | 'InvalidProfileOption' | 'UnsupportedImportMode' | 'InvalidTitle'
  | 'InvalidKey' | 'MissingFile' | 'InvalidMultipart' | 'InvalidZip'
  | 'AccessDenied' | 'NoSuchKey' | 'NoSuchBucket' | 'KeyAlreadyExists'
  | 'DocumentMoved' | 'PayloadTooLarge' | 'UnsupportedMedia'
  | 'InternalStateUnavailable'
  | 'InvalidManifest' | 'InvalidDocument' | 'UnsupportedFormatVersion'
  | 'UnsupportedNodeType' | 'UnsupportedNodeVersion' | 'UnsupportedFeature'
  | 'ChecksumMismatch' | 'AssetIntegrityError' | 'InvalidLink'
  | 'InvalidHostAnchor' | 'InvalidBlockId' | 'InvalidComments'
  | 'InvalidHistory' | 'HistoryTooLarge' | 'CommentsTooLarge'
  | 'UnexpectedEntry' | 'MissingEntry' | 'InvalidEntryPath'
  | 'DuplicateEntry' | 'SymlinkEntry' | 'DirectoryEntry'
  | 'EncryptedEntry' | 'UnsupportedCompression';

export class FlowdocError extends HttpError {
  readonly code: FlowdocErrorCode;
  constructor(status: number, code: FlowdocErrorCode, message: string);
}
```

If `HttpError` has no `code` field, add `readonly code?: string` and include it in the API error response body in Task 13.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/limits.test.ts src/flowdoc/errors.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/types.ts packages/server/src/flowdoc/limits.ts \
  packages/server/src/flowdoc/errors.ts packages/server/src/flowdoc/limits.test.ts \
  packages/server/src/flowdoc/errors.test.ts packages/server/src/env.ts .env.example
git commit -m "feat(flowdoc): add format types, limits, and errors"
```

---

### Task 2: Safe ZIP reader and writer

**Review override:** validate the central directory and allowed entry set
before inflating; reject symlinks, devices, FIFOs, sockets, duplicate entries,
absolute/backslash/NUL paths, encrypted entries, and unsupported methods;
enforce actual inflated bytes; close every stream on every error.

**Files:**
- Create: `packages/server/src/flowdoc/zip.ts`, `packages/server/src/flowdoc/zip.test.ts`
- Modify: `packages/server/package.json` (add `yauzl`, `yazl`; dev types)

**Interfaces:**
- Consumes: `FlowdocLimits`, `FlowdocError`.
- Produces (as shipped after the fix reviews — all async; yauzl is async-only):
  - `type FlowdocZipEntry = {path: string; bytes: Buffer; compress?: boolean}`
  - `type FlowdocZip = {paths: readonly string[]; has(path: string): boolean; read(path: string): Promise<Buffer>; close(): Promise<void>}`
  - `openFlowdocZip(bytes: Buffer, limits: FlowdocLimits): Promise<FlowdocZip>` — validates the whole central directory without inflating; `read()` opens a stream only for the requested path, so the manifest can be read and the allowed set checked before anything else is inflated
  - `writeFlowdocZip(entries: FlowdocZipEntry[], limits: FlowdocLimits): Promise<Buffer>` — preserves caller order (Task 6 sorts before calling), preflights input bytes against `maxBytes`, and aborts the build the moment output crosses the cap
  - `readFlowdocZip(bytes: Buffer, limits: FlowdocLimits, allowedPaths?: readonly string[]): Promise<Map<string, Buffer>>` — convenience wrapper; entries outside `allowedPaths` are rejected with `UnexpectedEntry` before any inflation; always closes the ZIP

- [ ] **Step 1: Write the failing round-trip and safety tests**

```ts
// packages/server/src/flowdoc/zip.test.ts
import {describe, expect, it} from 'vitest';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {readFlowdocZip, writeFlowdocZip} from './zip.js';
import {makeRawZip} from './zip.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

describe('writeFlowdocZip / readFlowdocZip', () => {
  it('round-trips entries and preserves bytes', () => {
    const bytes = writeFlowdocZip(
      [
        {path: 'manifest.json', bytes: Buffer.from('{}')},
        {path: 'assets/a.png', bytes: Buffer.from([1, 2, 3]), compress: false},
      ],
      limits,
    );
    const files = readFlowdocZip(bytes, limits);
    expect([...files.keys()]).toEqual(['manifest.json', 'assets/a.png']);
    expect(files.get('assets/a.png')).toEqual(Buffer.from([1, 2, 3]));
  });

  it('rejects traversal, absolute, backslash, NUL, and dot paths', () => {
    for (const path of ['../evil', '/etc/passwd', 'assets\\x', 'a\0b', 'assets/./x', 'assets//x']) {
      const zip = makeRawZip([{path, bytes: Buffer.from('x')}]);
      expect(() => readFlowdocZip(zip, limits), path).toThrow(FlowdocError);
    }
  });

  it('rejects symlinks, directories, duplicates, encryption, and bad methods', () => {
    expect(() => readFlowdocZip(makeRawZip([{path: 'a', bytes: Buffer.from('x'), mode: 0o120777}]), limits))
      .toThrow(/symlink/i);
    expect(() => readFlowdocZip(makeRawZip([{path: 'a', bytes: Buffer.from('x'), directory: true}]), limits))
      .toThrow(/directory/i);
    expect(() => readFlowdocZip(makeRawZip([
      {path: 'a', bytes: Buffer.from('1')},
      {path: 'a', bytes: Buffer.from('2')},
    ]), limits)).toThrow(/duplicate/i);
    expect(() => readFlowdocZip(makeRawZip([{path: 'a', bytes: Buffer.from('x'), encrypted: true}]), limits))
      .toThrow(/encrypted/i);
    expect(() => readFlowdocZip(makeRawZip([{path: 'a', bytes: Buffer.from('x'), method: 99}]), limits))
      .toThrow(/compression/i);
  });

  it('enforces entry count, size, total, and compression-ratio limits', () => {
    const zip = makeRawZip([
      {path: 'a', bytes: Buffer.from('1')},
      {path: 'b', bytes: Buffer.from('2')},
    ]);
    expect(() => readFlowdocZip(zip, {...limits, maxEntries: 1})).toThrow(/entries/i);
    expect(() => readFlowdocZip(zip, {...limits, maxEntryBytes: 0})).toThrow(/size/i);
    expect(() => readFlowdocZip(zip, {...limits, maxTotalUncompressedBytes: 1})).toThrow(/total/i);
    const zeros = makeRawZip([{path: 'a', bytes: Buffer.alloc(1_000_000)}]);
    expect(() => readFlowdocZip(zeros, {...limits, maxCompressionRatio: 5})).toThrow(/ratio/i);
  });

  it('rejects empty and truncated zips', () => {
    expect(() => readFlowdocZip(Buffer.alloc(0), limits)).toThrow(/ZIP/i);
    const valid = writeFlowdocZip([{path: 'a', bytes: Buffer.from('x')}], limits);
    expect(() => readFlowdocZip(valid.subarray(0, valid.length - 10), limits)).toThrow(/ZIP/i);
  });
});
```

Add `zip.test-helpers.ts` with `makeRawZip(entries)` that writes a minimal ZIP (local headers + central directory) so tests can set arbitrary names, Unix modes, directory flags, encryption flags, and compression methods. Do not use it in production.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/zip.test.ts`
Expected: FAIL with "Cannot find module './zip.js'".

- [ ] **Step 3: Implement the ZIP wrapper**

Use `yauzl.fromBuffer(bytes, {lazyEntries: true, validateEntrySizes: true, decodeStrings: true})`. For each entry:

- reject `entry.fileName` with `\0`, `\\`, leading `/`, drive prefix `^[A-Za-z]:`, empty segments, `.`/`..`, or length > 255 (code `InvalidEntryPath`);
- reject trailing `/` or external attribute `0x10` (`DirectoryEntry`);
- reject Unix mode `(externalFileAttributes >>> 16) & 0o170000 === 0o120000` (`SymlinkEntry`);
- reject `generalPurposeBitFlag & 0x1` or `entry.isEncrypted()` (`EncryptedEntry`);
- reject `compressionMethod` not in `{0, 8}` (`UnsupportedCompression`);
- reject `uncompressedSize > maxEntryBytes` or `compressedSize > 0 && uncompressedSize / compressedSize > maxCompressionRatio` (`PayloadTooLarge`);
- sum `uncompressedSize` and reject over `maxTotalUncompressedBytes` (`PayloadTooLarge`);
- count entries and reject over `maxEntries` (`PayloadTooLarge`);
- reject duplicate names (`DuplicateEntry`);
- collect each entry's bytes with a running actual-size check, then verify actual length equals `uncompressedSize`.

Use `yazl` for writing: validate every path with the same traversal rules, then fixed `mtime` 1980-01-01, mode `0o100644`, sorted entries, `compress: false` for `assets/*`, default deflate otherwise. Collect the output stream into a Buffer and reject if it exceeds `maxBytes` (`PayloadTooLarge`).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/zip.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/zip.ts packages/server/src/flowdoc/zip.test.ts \
  packages/server/src/flowdoc/zip.test-helpers.ts packages/server/package.json package-lock.json
git commit -m "feat(flowdoc): add bounded ZIP reader and writer"
```

---

### Task 3: Manifest build, parse, and validate

**Files:**
- Create: `packages/server/src/flowdoc/manifest.ts`, `packages/server/src/flowdoc/manifest.test.ts`

**Interfaces:**
- Consumes: `FlowdocManifest`, `FlowdocAssetEntry`, `FlowdocProfile`, `FlowdocSource`, `FlowdocError`, `FlowdocLimits`.
- Produces:
  - `buildManifest(input: BuildManifestInput): FlowdocManifest`
  - `parseManifest(bytes: Buffer, limits: FlowdocLimits): FlowdocManifest`
  - `BuildManifestInput` with `profile`, `source`, `lexicalVersion`, `document`, `assets`, `commentsCount`, `historyVersions`, `historyIncluded`, `checksums`, `warnings`.

- [ ] **Step 1: Write the failing manifest tests**

```ts
// packages/server/src/flowdoc/manifest.test.ts
import {describe, expect, it} from 'vitest';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {buildManifest, parseManifest} from './manifest.js';
import {makeManifest, makeSource} from './manifest.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
const document = {
  root: {
    type: 'root', version: 1, format: '', indent: 0, direction: null,
    children: [{
      type: 'paragraph', version: 1, format: '', indent: 0, direction: null,
      textFormat: 0, textStyle: '', '$': {blockId: 'b1'},
      children: [{type: 'text', text: 'Hi', format: 0, style: '', mode: 'normal', detail: 0}],
    }],
  },
};

it('derives nodeTypes, features, comments, and history', () => {
  const manifest = buildManifest({
    profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
    document, assets: [], commentsCount: 2, historyVersions: 1,
    historyIncluded: true, checksums: {}, warnings: [],
  });
  expect(manifest.nodeTypes).toContainEqual({type: 'paragraph', version: 1});
  expect(manifest.features).toMatchObject({comments: true, history: true, blockIds: true});
  expect(manifest.requiredFeatures).toContain('comments');
  expect(manifest.comments).toEqual({included: true, file: 'comments.json', count: 2});
  expect(manifest.history).toEqual({included: true, file: 'history.json', versions: 1});
});

it('rejects a content profile with comments or history', () => {
  expect(() => buildManifest({
    profile: 'content', source: makeSource(), lexicalVersion: '0.54.0',
    document, assets: [], commentsCount: 1, historyVersions: 0,
    historyIncluded: false, checksums: {}, warnings: [],
  })).toThrow(FlowdocError);
});

it('rejects wrong format, version, profile, checksum, and extra files', () => {
  expect(() => parseManifest(Buffer.from('{}'), limits)).toThrow(/manifest/i);
  expect(() => parseManifest(makeManifestBytes({formatVersion: 2}), limits)).toThrow(/version/i);
  expect(() => parseManifest(makeManifestBytes({profile: 'merge'}), limits)).toThrow(/profile/i);
  expect(() => parseManifest(makeManifestBytes({checksums: {'document.json': 'sha256:zz'}}), limits))
    .toThrow(/checksum/i);
  expect(() => parseManifest(makeManifestBytes({extra: true}), limits)).toThrow(/manifest/i);
});

it('rejects unknown required features but allows unknown optional ones', () => {
  expect(() => parseManifest(makeManifestBytes({requiredFeatures: ['sealedBlocks']}), limits))
    .toThrow(/feature/i);
  expect(parseManifest(makeManifestBytes({features: {...makeManifest().features, futureThing: true} as any}), limits).warnings)
    .toContain('unknown optional feature futureThing');
});

it('rejects inconsistent asset paths and duplicate ids', () => {
  expect(() => parseManifest(makeManifestBytes({
    assets: [{...makeManifest().assets[0], path: 'assets/other.png'}],
  }), limits)).toThrow(/asset path/i);
  expect(() => parseManifest(makeManifestBytes({
    assets: [makeManifest().assets[0], makeManifest().assets[0]],
  }), limits)).toThrow(/duplicate/i);
});
```

Add `manifest.test-helpers.ts` with `makeSource()`, `makeManifest()`, and `makeManifestBytes(overrides)` (JSON text).

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/manifest.test.ts`
Expected: FAIL with "Cannot find module './manifest.js'".

- [ ] **Step 3: Implement `buildManifest` and `parseManifest`**

`parseManifest` rejects non-objects, missing/extra required keys, wrong literals, non-array `nodeTypes`/`assets`/`requiredFeatures`, checksum values not matching `^sha256:[0-9a-f]{64}$`, checksum keys that are not safe relative paths, and manifests over `maxManifestBytes`. Unknown top-level keys are allowed only if they start with `x-`; otherwise `InvalidManifest`. Unknown `features` keys are permitted and become warnings; unknown names in `requiredFeatures` are `UnsupportedFeature`. Reject control characters and over-length values in `source.title`, `source.bucket`, `source.key`, `source.exportedBy`, and every warning.

`buildManifest` derives `nodeTypes` by walking `document` (max version per type), sets `features.comments = profile === 'archive'`, `features.history = historyIncluded`, `features.images = assets.length > 0`, and derives `requiredFeatures` from every true feature. It sets `comments`/`history` exactly as in the spec.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/manifest.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/manifest.ts packages/server/src/flowdoc/manifest.test.ts \
  packages/server/src/flowdoc/manifest.test-helpers.ts
git commit -m "feat(flowdoc): build and validate the manifest"
```

---

### Task 4: Document validation, mark stripping, and reference remapping

**Review override:** validate every supported node against a strict schema,
including child types and scalar/array limits; allowlist CSS properties and
values; canonicalize URLs; keep unknown `$` state inert and unread by
renderers.

**Files:**
- Create: `packages/server/src/flowdoc/document.ts`, `packages/server/src/flowdoc/document.test.ts`

**Interfaces:**
- Consumes: `createHeadlessEditor` from `../editor.js`; `SerializedEditorState`; `FlowdocError`; `FlowdocLimits`.
- Produces:
  - `KNOWN_NODE_TYPES: Record<string, number>`
  - `validateDocumentState(state: unknown, options: DocumentValidationOptions): DocumentValidationResult`
  - `stripCommentMarks(state: SerializedEditorState): {document: SerializedEditorState; stripped: number}`
  - `remapDocumentState(state, maps, options): {document: SerializedEditorState; warnings: string[]}`
  - `DocumentValidationOptions` `{mode:'export'|'import'; limits; assetIds?: Set<string>; threadIds?: Set<string>; stripMarks?: boolean}`
  - `DocumentValidationResult` `{document; referencedAssetIds: Set<string>; threadIds: Set<string>; warnings: string[]}`

- [ ] **Step 1: Write the failing document tests**

```ts
// packages/server/src/flowdoc/document.test.ts
import {describe, expect, it} from 'vitest';
import {createHeadlessEditor} from '../editor.js';
import {KNOWN_NODE_TYPES, remapDocumentState, stripCommentMarks, validateDocumentState} from './document.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {makeDocument} from './document.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
const assetId = '33333333-3333-4333-8333-333333333333';

it('keeps the known-node registry in sync with the server headless editor', () => {
  const editor = createHeadlessEditor();
  expect(new Set([...editor._nodes.keys()])).toEqual(new Set(Object.keys(KNOWN_NODE_TYPES)));
});

it('preserves block ids and unknown $ state', () => {
  const result = validateDocumentState(makeDocument({blockId: 'b1', state: {future: 'x'}}), {
    mode: 'export', limits, assetIds: new Set([assetId]), threadIds: new Set(['c-1']),
  });
  const paragraph = result.document.root.children[0] as any;
  expect(paragraph.$).toEqual({blockId: 'b1', future: 'x'});
});

it('strips markIds for content and leaves block ids', () => {
  const {document, stripped} = stripCommentMarks(makeDocument({blockId: 'b1', markIds: ['c-1']}));
  expect(stripped).toBe(1);
  expect((document.root.children[0] as any).$).toEqual({blockId: 'b1'});
  expect(document.root.children[0].children[0].$).toBeUndefined();
});

it('rejects unknown node types and versions with a clear message', () => {
  expect(() => validateDocumentState({root: {type: 'root', children: [{type: 'sealed-block', version: 1}]}}, {mode: 'import', limits}))
    .toThrow(/sealed-block/);
  expect(() => validateDocumentState(makeDocument({node: {type: 'lce-image', version: 2, assetId, alt: '', width: null, height: null}}), {mode: 'import', limits}))
    .toThrow(/lce-image@2/);
});

it('rejects duplicate block ids, unsafe links, and prototype keys', () => {
  expect(() => validateDocumentState(makeDocument({blockId: 'b1', duplicateBlockId: 'b1'}), {mode: 'import', limits}))
    .toThrow(FlowdocError);
  expect(() => validateDocumentState(makeDocument({link: 'javascript:alert(1)'}), {mode: 'import', limits}))
    .toThrow(/link/i);
  expect(() => validateDocumentState(JSON.parse('{"root":{"__proto__":{"x":1},"type":"root","children":[]}}'), {mode: 'import', limits}))
    .toThrow(/document/i);
});

it('falls back to the label for an invalid host anchor on import but fails on export', () => {
  const doc = makeDocument({node: {type: 'host-anchor', version: 1, anchorType: 'c', ref: 'x'.repeat(5000), label: 'Safe', display: 'inline'}});
  expect(validateDocumentState(doc, {mode: 'import', limits}).warnings).toContain('host anchor ref truncated');
  expect(() => validateDocumentState(doc, {mode: 'export', limits})).toThrow(/anchor/i);
});

it('remaps asset ids and thread ids and warns about orphan marks', () => {
  const doc = makeDocument({blockId: 'b1', markIds: ['c-1', 'c-unknown'], assetId});
  const result = remapDocumentState(doc, {
    assetIds: new Map([[assetId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']]),
    threadIds: new Map([['c-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']]),
  }, {allowMissingAssets: false});
  expect((result.document.root.children[0] as any).$).toEqual({blockId: 'b1'});
  expect(result.document.root.children[0].children[0].$).toEqual({markIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'c-unknown']});
  expect(result.warnings).toContain('orphan comment mark c-unknown');
});
```

Add `document.test-helpers.ts` with `makeDocument(options)` producing a paragraph containing a text node, optional `lce-image` and `host-anchor` nodes, optional `link` node, and optional duplicate block id.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/document.test.ts`
Expected: FAIL with "Cannot find module './document.js'".

- [ ] **Step 3: Implement the document module**

`KNOWN_NODE_TYPES` must map: `root`, `paragraph`, `text`, `heading`, `quote`, `list`, `listitem`, `link`, `linebreak`, `table`, `tablerow`, `tablecell`, `lce-image: 1`, `host-anchor: 1`. The registry-sync test pins it to `createHeadlessEditor()._nodes`.

Validation order: reject prototype keys first; check depth/node count; then walk. For each node:
- require string `type`; look up in `KNOWN_NODE_TYPES`; unknown -> `UnsupportedNodeType` with the type name.
- if `version` is present, require a positive integer and `<= KNOWN_NODE_TYPES[type]`; for `lce-image`/`host-anchor` require exactly 1.
- `text` nodes require a string `text`; `link` nodes validate `url` with the link rules; `lce-image` validates `assetId` UUID, `alt` <= 1024, dimensions; `host-anchor` validates fields.
- collect `blockId`, reject duplicates and values not matching `^[A-Za-z0-9_-]{1,64}$`.
- collect `markIds` from `$`; in `content`/strip mode remove them.
- `assetIds` absent means missing references are allowed (history); otherwise a missing `lce-image` asset is `AssetIntegrityError`.
- on import, invalid host anchor becomes a text node (inline) or paragraph (block) with the safe label and a warning; on export it throws `InvalidHostAnchor`.

`stripCommentMarks` deep-clones and removes `markIds` from every `$`, deleting `$` if it becomes empty.

`remapDocumentState` deep-clones via `structuredClone`, replaces `assetId` and `markIds` from the maps, and leaves unknown valid marks unchanged with a warning.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/document.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/document.ts packages/server/src/flowdoc/document.test.ts \
  packages/server/src/flowdoc/document.test-helpers.ts
git commit -m "feat(flowdoc): validate and remap Lexical document state"
```

---

### Task 5: Comments and history file validation/remapping

**Approved-decision override (D4):** an export of a document with more than
200 versions carries a truncated history — the latest 200 versions, re-indexed
contiguously from 0, with `historyTruncated: true` and a warning. This task
adds the flag to the history file type and validator so a truncated archive
parses, validates, and re-imports with a warning instead of failing.

**Files:**
- Create: `packages/server/src/flowdoc/comments.ts`, `packages/server/src/flowdoc/history.ts`, `packages/server/src/flowdoc/comments.test.ts`, `packages/server/src/flowdoc/history.test.ts`
- Modify: `packages/server/src/flowdoc/types.ts` — add the optional `historyTruncated` flag to `FlowdocHistoryFile` (added here per D4, not in Task 1)

**Interfaces:**
- Consumes: `FlowdocCommentsFile`, `FlowdocCommentThread`, `FlowdocHistoryFile`, `FlowdocError`, `FlowdocLimits`, `remapDocumentState`, `validateDocumentState`.
- Produces:
  - `validateCommentsFile(input: unknown, options: {assetIds: Set<string>; limits: FlowdocLimits}): FlowdocCommentsFile`
  - `remapComments(file: FlowdocCommentsFile, maps: {assetIds: Map<string,string>; threadIds: Map<string,string>; generateId: () => string}): FlowdocCommentsFile`
  - `validateHistoryFile(input: unknown, options: {limits: FlowdocLimits; onWarning?: (warning: string) => void}): FlowdocHistoryFile`
  - `remapHistory(file, maps: {assetIds; threadIds}): {file: FlowdocHistoryFile; warnings: string[]}`

**As shipped:** `historyTruncated` already existed on the type at the base
commit. `validateHistoryFile` forwards each version document's
`validateDocumentState` warnings through the optional `onWarning` collector so
the import response can aggregate and cap them; `remapHistory` remains
remap-warning-only and does not duplicate them.

- [ ] **Step 1: Write the failing comments tests**

```ts
// packages/server/src/flowdoc/comments.test.ts
import {describe, expect, it} from 'vitest';
import {remapComments, validateCommentsFile} from './comments.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {makeComments} from './comments.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
const assetId = '33333333-3333-4333-8333-333333333333';

it('accepts text and image threads and preserves resolved state', () => {
  const file = validateCommentsFile(makeComments(), {assetIds: new Set([assetId]), limits});
  expect(file.threads[0].resolved).toBe(false);
  expect(file.threads[1].anchor).toEqual({kind: 'image', assetId, x: 0.5, y: 0.25});
});

it('rejects bad anchors, coordinates, ids, timestamps, and limits', () => {
  expect(() => validateCommentsFile({threads: [{...makeComments().threads[0], anchor: {kind: 'image', assetId, x: 2, y: 0}}]}, {assetIds: new Set([assetId]), limits})).toThrow(/coordinates/i);
  expect(() => validateCommentsFile({threads: [{...makeComments().threads[0], id: 'bad id'}]}, {assetIds: new Set(), limits})).toThrow(/comment id/i);
  expect(() => validateCommentsFile({threads: [{...makeComments().threads[0], createdAt: 'not-a-date'}]}, {assetIds: new Set(), limits})).toThrow(/timestamp/i);
  expect(() => validateCommentsFile({threads: Array.from({length: 3}, () => makeComments().threads[0])}, {assetIds: new Set(), limits: {...limits, maxCommentThreads: 2}})).toThrow(/threads/i);
});

it('remaps thread, reply, and image asset ids', () => {
  const file = remapComments(makeComments(), {
    assetIds: new Map([[assetId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']]),
    threadIds: new Map([['c-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']]),
    generateId: (() => { let n = 0; return () => `r-${++n}`; })(),
  });
  expect(file.threads[0].id).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  expect(file.threads[0].replies[0].id).toBe('r-1');
  expect(file.threads[1].anchor).toMatchObject({assetId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});
});
```

- [ ] **Step 2: Write the failing history tests**

```ts
// packages/server/src/flowdoc/history.test.ts
import {describe, expect, it} from 'vitest';
import {remapHistory, validateHistoryFile} from './history.js';
import {readFlowdocLimits} from './limits.js';
import {makeHistory} from './history.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

it('accepts contiguous chronological versions', () => {
  const file = validateHistoryFile(makeHistory(), {limits});
  expect(file.versions.map((v) => v.index)).toEqual([0, 1]);
});

it('rejects gaps, wrong order, and invalid timestamps', () => {
  expect(() => validateHistoryFile({versions: [{...makeHistory().versions[0], index: 1}]}, {limits})).toThrow(/index/i);
  expect(() => validateHistoryFile({versions: [makeHistory().versions[1], makeHistory().versions[0]]}, {limits})).toThrow(/order/i);
  expect(() => validateHistoryFile({versions: [{...makeHistory().versions[0], createdAt: 'x'}]}, {limits})).toThrow(/timestamp/i);
});

it('remaps marks and assets in every version', () => {
  const assetId = '33333333-3333-4333-8333-333333333333';
  const result = remapHistory(makeHistory({assetId, markId: 'c-1'}), {
    assetIds: new Map([[assetId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']]),
    threadIds: new Map([['c-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']]),
  });
  expect(JSON.stringify(result.file)).toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  expect(JSON.stringify(result.file)).toContain('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
});

it('accepts a D4-truncated history file and preserves the flag through remap', () => {
  const truncated = {...makeHistory(), historyTruncated: true};
  const file = validateHistoryFile(truncated, {limits});
  expect(file.historyTruncated).toBe(true);
  const remapped = remapHistory(file, {assetIds: new Map(), threadIds: new Map()});
  expect(remapped.file.historyTruncated).toBe(true);
  expect(remapped.warnings).toContain('history truncated at export; older versions absent');
});
```

Add `comments.test-helpers.ts` and `history.test-helpers.ts`.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/comments.test.ts src/flowdoc/history.test.ts`
Expected: FAIL with missing modules.

- [ ] **Step 4: Implement the validators and remappers**

`validateCommentsFile` enforces the spec's limits, author field lengths, id regex, ISO timestamps, anchor shape, coordinates `[0,1]`, and that every image anchor's `assetId` is in `assetIds`. Reject unknown keys on threads/replies/anchors with `InvalidComments`.

`remapComments` maps ids, generates new reply ids with the injected `generateId`, maps image anchor asset ids, and preserves timestamps/resolved state.

`validateHistoryFile` enforces version cap, contiguous `index` from 0, chronological `createdAt`, valid `sourceVersionId` (positive integer), and calls `validateDocumentState` with `mode: 'import'` and no `assetIds` (missing historical assets are allowed). It also accepts the optional top-level `historyTruncated: boolean` (default `false`) added by D4: truncated exports re-index their versions contiguously from 0, so the contiguous-index rule already holds, and the flag must never make a file invalid.

`remapHistory` calls `remapDocumentState` per version with `allowMissingAssets: true`, collects warnings, preserves `historyTruncated`, and adds the warning `history truncated at export; older versions absent` when the flag is set, so the import response surfaces it. It returns the remapped file.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/comments.test.ts src/flowdoc/history.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/server/src/flowdoc/comments.ts packages/server/src/flowdoc/comments.test.ts \
  packages/server/src/flowdoc/comments.test-helpers.ts \
  packages/server/src/flowdoc/history.ts packages/server/src/flowdoc/history.test.ts \
  packages/server/src/flowdoc/history.test-helpers.ts
git commit -m "feat(flowdoc): validate and remap comments and history"
```

---

### Task 6: Pure export builder

**Files:**
- Create: `packages/server/src/flowdoc/build.ts`, `packages/server/src/flowdoc/build.test.ts`

**Interfaces:**
- Consumes: `writeFlowdocZip` (async — always `await` it), `buildManifest`, `validateDocumentState`, `stripCommentMarks`, `FlowdocCommentsFile`, `FlowdocHistoryFile`.
- Produces:
  - `type BuildFlowdocInput = {profile; source; document; comments; history; assets: Array<{entry: FlowdocAssetEntry; bytes: Buffer}>; warnings; limits}`
  - `buildFlowdoc(input: BuildFlowdocInput): Promise<{bytes: Buffer; manifest: FlowdocManifest}>`

**Entry-order ruling (fix review, 2026-12-05):** `writeFlowdocZip` preserves the
caller's entry order. `buildFlowdoc` is therefore responsible for deterministic
ordering: it must sort its entries into the documented order (manifest, then
remaining paths sorted) before calling `writeFlowdocZip`, so identical input
always produces identical archive bytes.

**As shipped:** `BuildFlowdocInput` also takes `lexicalVersion` (the manifest
requires it and the pure builder has no other source). The builder re-validates
comments and history, verifies each asset's SHA-256/byte size, sorts assets by
id, adds `maxAssets`/`maxHistoryVersions` count guards, and does not call
`stripCommentMarks` separately — `validateDocumentState(..., {stripMarks:true})`
already produces the stripped content document.

- [ ] **Step 1: Write the failing builder tests**

```ts
// packages/server/src/flowdoc/build.test.ts
import {describe, expect, it} from 'vitest';
import {buildFlowdoc} from './build.js';
import {readFlowdocLimits} from './limits.js';
import {readFlowdocZip} from './zip.js';
import {makeBuildInput} from './build.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

it('builds a content archive without comments, history, or markIds', async () => {
  const {bytes, manifest} = await buildFlowdoc(makeBuildInput({profile: 'content'}));
  expect(manifest.comments.included).toBe(false);
  expect(manifest.history.included).toBe(false);
  const files = await readFlowdocZip(bytes, limits);
  expect(files.has('comments.json')).toBe(false);
  expect(files.has('history.json')).toBe(false);
  expect(files.get('document.json')!.toString()).not.toContain('markIds');
});

it('builds an archive with comments and history and checksums every file', async () => {
  const {bytes, manifest} = await buildFlowdoc(makeBuildInput({profile: 'archive', includeHistory: true}));
  expect(manifest.comments.included).toBe(true);
  expect(manifest.history.included).toBe(true);
  const files = await readFlowdocZip(bytes, limits);
  expect(files.has('comments.json')).toBe(true);
  expect(files.has('history.json')).toBe(true);
  expect(files.has('assets/33333333-3333-4333-8333-333333333333.png')).toBe(true);
  for (const [path, checksum] of Object.entries(manifest.checksums)) {
    expect(checksum, path).toMatch(/^sha256:[0-9a-f]{64}$/);
  }
});

it('fails when a referenced document asset is missing', async () => {
  await expect(buildFlowdoc(makeBuildInput({profile: 'content', assets: []}))).rejects.toThrow(/asset/i);
});

it('fails when a comment image anchor has no asset', async () => {
  await expect(buildFlowdoc(makeBuildInput({profile: 'archive', assets: [], commentsWithImageAnchor: true}))).rejects.toThrow(/asset/i);
});

it('writes stable entry order and a SHA-256 for every non-manifest file', async () => {
  const {bytes, manifest} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
  expect(Object.keys(manifest.checksums).sort()).toEqual([
    'assets/33333333-3333-4333-8333-333333333333.png',
    'comments.json',
    'document.json',
  ]);
  expect(bytes.subarray(0, 2)).toEqual(Buffer.from('PK'));
  // The builder sorted before writing: central-directory order is deterministic.
  const files = await readFlowdocZip(bytes, limits);
  expect(files.has('manifest.json')).toBe(true);
});
```

Add `build.test-helpers.ts` with a 4×4 PNG via `sharp`, `makeBuildInput`, and a comments fixture.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/build.test.ts`
Expected: FAIL with "Cannot find module './build.js'".

- [ ] **Step 3: Implement `buildFlowdoc`**

Order: validate the document in export mode with the provided asset ids and thread ids; for `content`, force `comments` and `history` to `null`, strip marks, and do not write their files; assert every referenced asset is present; for `archive`, assert every comment image anchor references a provided asset; serialize JSON with `JSON.stringify(value, null, 2) + '\n'`; compute SHA-256 for each file; build the manifest; sort entries into the documented order (manifest first, then the remaining paths sorted) and `await writeFlowdocZip(sortedEntries, input.limits)`; return bytes and manifest.

Do not read the database or storage. Missing comment-asset degradation is the export service's job, not the builder's.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/build.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/build.ts packages/server/src/flowdoc/build.test.ts \
  packages/server/src/flowdoc/build.test-helpers.ts
git commit -m "feat(flowdoc): add the pure export builder"
```

---

### Task 7: Pure import parser

**Files:**
- Create: `packages/server/src/flowdoc/parse.ts`, `packages/server/src/flowdoc/parse.test.ts`

**Interfaces:**
- Consumes: `openFlowdocZip` (async, selective extraction — see Task 2), `parseManifest`, `validateDocumentState`, `validateCommentsFile`, `validateHistoryFile`, `processImage`, `FlowdocLimits`.
- Produces:
  - `parseFlowdoc(bytes: Buffer, limits: FlowdocLimits): Promise<ParsedFlowdoc>`

**As shipped:** `FLOWDOC_LEXICAL_VERSION` is defined locally in `parse.ts` as
`0.54.0` (lift to a shared module if Task 11 needs it). Checksum key-set
mismatches use `InvalidManifest`. `processImage`'s own
`UnsupportedImageError`/`AssetTooLargeError` propagate unwrapped for the HTTP
layer to map. Manifest warnings, history validation warnings, and the
content-mark warning are aggregated under `limits.maxWarnings`.

- [ ] **Step 1: Write the failing parser tests**

```ts
// packages/server/src/flowdoc/parse.test.ts
import {describe, expect, it} from 'vitest';
import {buildFlowdoc} from './build.js';
import {parseFlowdoc} from './parse.js';
import {readFlowdocLimits} from './limits.js';
import {readFlowdocZip} from './zip.js';
import {makeBuildInput} from './build.test-helpers.js';
import {
  appendZipEntry,
  makeJpegBytes,
  rebuildZip,
  replaceAssetAndRechecksum,
} from './parse.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

it('round-trips a built archive', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive', includeHistory: true}));
  const parsed = await parseFlowdoc(bytes, limits);
  expect(parsed.manifest.profile).toBe('archive');
  expect(parsed.document.root.type).toBe('root');
  expect(parsed.assets.get('33333333-3333-4333-8333-333333333333')?.processed.mimeType).toBe('image/png');
});

it('rejects a tampered document checksum', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
  const files = await readFlowdocZip(bytes, limits);
  const document = JSON.parse(files.get('document.json')!.toString());
  document.root.children[0].children[0].text = 'Tampered';
  const tampered = rebuildZip({...Object.fromEntries(files), 'document.json': Buffer.from(JSON.stringify(document))});
  await expect(parseFlowdoc(tampered, limits)).rejects.toThrow(/checksum/i);
});

it('rejects undeclared files and missing required files', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
  const patched = appendZipEntry(bytes, 'notes.txt', Buffer.from('x'));
  await expect(parseFlowdoc(patched, limits)).rejects.toThrow(/unexpected/i);
});

it('rejects a manifest/asset MIME mismatch after the manifest checksum is made valid', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
  const patched = replaceAssetAndRechecksum(bytes, 'assets/33333333-3333-4333-8333-333333333333.png', makeJpegBytes());
  await expect(parseFlowdoc(patched, limits)).rejects.toThrow(/asset|mime/i);
});

it('rejects a content profile that carries comments', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'content'}));
  const patched = appendZipEntry(bytes, 'comments.json', Buffer.from('{"threads":[]}'));
  await expect(parseFlowdoc(patched, limits)).rejects.toThrow(/manifest|unexpected/i);
});
```

Add `parse.test-helpers.ts` with `rebuildZip(files)`, `appendZipEntry`, `replaceZipEntry`, `replaceAssetAndRechecksum` (rewrites `manifest.json` checksum after replacing an asset), and `makeJpegBytes` (a 4×4 JPEG via `sharp`). The rebuild helpers must `await writeFlowdocZip` (it is async) or build raw ZIPs with `yauzl`-compatible structures.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/parse.test.ts`
Expected: FAIL with "Cannot find module './parse.js'".

- [ ] **Step 3: Implement `parseFlowdoc`**

Steps: `openFlowdocZip(bytes, limits)` and `await zip.read('manifest.json')` first; `parseManifest`; compute the allowed file set (`manifest.json`, `document.json`, optional `comments.json`/`history.json`, every manifest asset path); reject any other entry in `zip.paths` with `UnexpectedEntry` before inflating anything else; reject missing required entries with `MissingEntry`; then `await zip.read(...)` each remaining allowed entry and `await zip.close()` in a `finally`; verify every checksum; parse `document.json`; `validateDocumentState` in import mode with the manifest asset ids and comment thread ids; parse/validate comments and history; for every asset entry, verify SHA-256 and byte size, call `processImage(bytes, {maxBytes: env.ASSET_MAX_BYTES, maxPixels: env.ASSET_MAX_PIXELS})`, and require `processed.mimeType === entry.mimeType`; return a `ParsedFlowdoc`. Never use `readFlowdocZip(bytes, limits)` without an allowed set here — that inflates every entry before the manifest-derived set is known.

Add a warning for an unknown optional feature and for a `lexicalVersion` newer than `FLOWDOC_LEXICAL_VERSION`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/parse.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/parse.ts packages/server/src/flowdoc/parse.test.ts \
  packages/server/src/flowdoc/parse.test-helpers.ts
git commit -m "feat(flowdoc): parse and validate untrusted archives"
```

---

### Task 8: Pure import plan and id remapping

**Files:**
- Create: `packages/server/src/flowdoc/plan.ts`, `packages/server/src/flowdoc/plan.test.ts`

**Interfaces:**
- Consumes: `ParsedFlowdoc`, `remapDocumentState`, `remapComments`, `remapHistory`, `randomUUID`.
- Produces:
  - `type ImportPlanOptions = {title: string; documentId?: string; generateId?: () => string; limits?: FlowdocLimits}`
  - `planImport(parsed: ParsedFlowdoc, options: ImportPlanOptions): ImportPlan`

**As shipped:** `limits` is optional and defaults to
`readFlowdocLimits(process.env)` per call so an operator-configured
`FLOWDOC_MAX_WARNINGS` is honored. The returned title is trimmed. A supplied
`documentId` equal to the source manifest id is rejected (import-new-only), and
generated thread/reply ids are checked against every source comment id.

- [ ] **Step 1: Write the failing plan tests**

```ts
// packages/server/src/flowdoc/plan.test.ts
import {describe, expect, it} from 'vitest';
import {planImport} from './plan.js';
import {makeParsedFlowdoc} from './plan.test-helpers.js';

const id = (() => {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
})();

it('creates new document, asset, thread, and reply ids and keeps block ids', () => {
  const plan = planImport(makeParsedFlowdoc(), {title: 'Imported', generateId: id});
  expect(plan.documentId).toMatch(/^00000000-/);
  expect((plan.document.root.children[0] as any).$).toEqual({blockId: 'b1'});
  expect(plan.assets[0].newId).not.toBe(plan.assets[0].sourceId);
  expect(JSON.stringify(plan.document)).toContain(plan.assets[0].newId);
  const newThreadId = plan.comments!.threads[0].id;
  expect(newThreadId).not.toBe('c-1');
  expect(JSON.stringify(plan.document)).toContain(newThreadId);
});

it('warns about orphan marks and threads without failing', () => {
  const plan = planImport(makeParsedFlowdoc({orphanMark: 'c-unknown', orphanThread: true}), {title: 'Imported', generateId: id});
  expect(plan.warnings).toContain('orphan comment mark c-unknown');
  expect(plan.warnings.some((w) => w.includes('thread without mark'))).toBe(true);
});

it('strips marks and comments when the source is content', () => {
  const plan = planImport(makeParsedFlowdoc({profile: 'content'}), {title: 'Imported', generateId: id});
  expect(plan.comments).toBeNull();
  expect(JSON.stringify(plan.document)).not.toContain('markIds');
});

it('uses the request title over the manifest title', () => {
  expect(planImport(makeParsedFlowdoc(), {title: 'Override', generateId: id}).title).toBe('Override');
});
```

Add `plan.test-helpers.ts` with a parsed archive containing one image asset, two threads (text + image), and two history versions.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/plan.test.ts`
Expected: FAIL with "Cannot find module './plan.js'".

- [ ] **Step 3: Implement `planImport`**

Generate the new document id (provided or `randomUUID()`). Build an asset map and a thread map with `generateId` (default `randomUUID`). Remap the document, comments, and history. For content, force `comments: null` and strip marks. Collect warnings for orphan marks, orphan threads, history asset references, and the remappers' own warnings — including the D4 `history truncated at export; older versions absent` notice from `remapHistory`, which must reach the import response. Preserve block ids. Return the `ImportPlan`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/plan.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/plan.ts packages/server/src/flowdoc/plan.test.ts \
  packages/server/src/flowdoc/plan.test-helpers.ts
git commit -m "feat(flowdoc): plan new-document imports and remap ids"
```

---

### Task 9: Asset storage with a preassigned id

**Files:**
- Modify: `packages/server/src/assets.ts`
- Test: `packages/server/src/assets-import.test.ts`

**Interfaces:**
- Consumes: existing `processImage`, `generateAssetVariants`, `prepareAssetObject`.
- Produces:
  - `storeProcessedAsset(documentId: string, processed: ProcessedImage, options?: {assetId?: string; createdBy?: string | null}): Promise<AssetSummary>`
  - `uploadAsset` delegates to `storeProcessedAsset` and keeps its current signature.

**As shipped (review-amended, binding for Tasks 10–12):**

- The id is claimed atomically *before* any storage write via
  `claimAsset` (`INSERT ... ON CONFLICT (id) DO NOTHING`, row inserted with
  `deleted_at = now()`). A taken id throws `AssetIdConflictError`.
- All claim-owned writes are fenced by `{documentId, full wrappedDek, nonce}`:
  `insertAssetVariant(record, claim)` returns `null` when the fence no longer
  matches; `activateAsset` and `releaseAssetClaim` use the same fence.
- Queries see the asset only after `activateAsset` clears `deleted_at`; a crash
  leaves an invisible claim. Any sweep must only remove claims older than the
  request timeout.
- Storage keys are attempt-scoped:
  `documents/<doc>/assets/<id>/<attemptUuid>/<variant>`. Never reconstruct a key
  for new assets; use the `storageKey` stored in the row/variant.
- The returned value is a public `AssetSummary`, never the internal
  `AssetRecord` (no wrapped DEK, nonce, tag, or storage key).

- [ ] **Step 1: Write the failing test**

```ts
// packages/server/src/assets-import.test.ts
import sharp from 'sharp';
import {describe, expect, it} from 'vitest';
import {processImage, storeProcessedAsset} from './assets.js';

it('stores a processed image under a caller-supplied asset id', async () => {
  const png = await sharp({create: {width: 8, height: 5, channels: 3, background: {b: 1, g: 2, r: 3}}}).png().toBuffer();
  const processed = await processImage(png);
  const summary = await storeProcessedAsset('11111111-1111-4111-8111-111111111111', processed, {
    assetId: '33333333-3333-4333-8333-333333333333',
    createdBy: 'user_1',
  });
  expect(summary.id).toBe('33333333-3333-4333-8333-333333333333');
  expect(summary.mimeType).toBe('image/png');
});

it('rejects a non-UUID preassigned id', async () => {
  const png = await sharp({create: {width: 8, height: 5, channels: 3, background: {b: 1, g: 2, r: 3}}}).png().toBuffer();
  const processed = await processImage(png);
  await expect(storeProcessedAsset('11111111-1111-4111-8111-111111111111', processed, {assetId: 'nope'}))
    .rejects.toThrow(/asset id/i);
});
```

Mock `./assets-db.js`, `./storage.js`, `./crypto.js`, and `./assets-variants.js` with `vi.mock` so the test does not need Postgres or object storage. Assert that `claimAsset` receives `id: '33333333-3333-4333-8333-333333333333'` and that `storeProcessedAsset` returns the summary produced by the mock. The second test asserts the UUID check before any storage call.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/assets-import.test.ts`
Expected: FAIL because `storeProcessedAsset` is not exported.

- [ ] **Step 3: Refactor `uploadAsset`**

Extract the body after `processImage` into `storeProcessedAsset`. Validate `options.assetId` with the existing UUID regex and throw `new Error('Invalid asset id')` if it fails. Use `options.assetId ?? randomUUID()`. Keep the existing cleanup on failure and the existing return shape. The round-1 review changed the failure path to a claim/fence design — see “As shipped” above for the binding implementation. `uploadAsset` becomes:

```ts
export async function uploadAsset(documentId, input, createdBy = null) {
  return storeProcessedAsset(documentId, await processImage(input), {createdBy});
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/assets-import.test.ts src/assets-image.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/assets.ts packages/server/src/assets-import.test.ts
git commit -m "feat(assets): store a processed image under a preassigned id"
```

---

### Task 10: Import persistence helpers, audit migration, and JSON-to-Yjs conversion

**Files:**
- Modify: `packages/server/src/comments-db.ts`, `packages/server/src/history-db.ts`, `packages/server/src/seed.ts`
- Create: `migrations/0004_flowdoc_transfers.sql`, `packages/server/src/flowdoc/audit-db.ts`, `packages/server/src/flowdoc/audit-db.test.ts`, `packages/server/src/flowdoc/persistence.test.ts`

**Interfaces:**
- Consumes: `pool`, `DocumentSummary`, `Actor`, `FlowdocCommentThread`, `FlowdocHistoryVersion`, `createHeadlessEditor`, `bindHeadlessDocument`.
- Produces:
  - `insertImportedCommentThreads(documentId: string, threads: FlowdocCommentThread[]): Promise<void>`
  - `getLatestVersion(documentId: string): Promise<{id: number; state: Buffer} | null>`
  - `listVersionStates(documentId: string, limit: number): Promise<Array<{id: number; actor: Actor; actors: Actor[]; summary: string; createdAt: string; state: Buffer}>>`
  - `insertVersionAt(documentId, actor, actors, summary, state, createdAt: Date): Promise<void>`
  - `insertVersion` delegates to `insertVersionAt(..., new Date())`.
  - `createYStateFromJSON(json: SerializedEditorState): Uint8Array`
  - `recordFlowdocTransfer(input): Promise<void>`

**As shipped:** `0004_flowdoc_transfers.sql` adds the staging fields Task 12
needs (`title`, `profile`, `include_history`, `source_revision`, `warnings`) and
a `(status, updated_at)` janitor index; `0004_flowdoc_transfers.down.sql` drops
both tables. The audit idempotency test is comment-sensitive (deferred minor).

- [ ] **Step 1: Write the failing persistence tests**

```ts
// packages/server/src/flowdoc/persistence.test.ts
import {describe, expect, it, vi} from 'vitest';
import {createYStateFromJSON} from '../seed.js';
import {readStateAsJSON} from '../seed.js';

it('round-trips JSON state and keeps block ids', () => {
  const json = {root: {type: 'root', version: 1, format: '', indent: 0, direction: null, children: [
    {type: 'paragraph', version: 1, format: '', indent: 0, direction: null, textFormat: 0, textStyle: '', '$': {blockId: 'b1'}, children: []},
  ]}};
  const state = createYStateFromJSON(json);
  const back = readStateAsJSON(state);
  expect((back.root.children[0] as any).$).toEqual({blockId: 'b1'});
});
```

`audit-db.test.ts` mocks `../db-pool.js` and asserts `recordFlowdocTransfer` inserts `direction`, `document_id`, `bucket`, `key`, `actor_id`, `profile`, `include_history`, `format_version`, `source_revision`, `status`, `error_code`, `archive_sha256`, `byte_size`, `request_id`, and `warnings`. A separate test reads `migrations/0004_flowdoc_transfers.sql` and asserts it creates `flowdoc_transfers` and its indexes; there is no runtime DDL.

`persistence.test.ts` mocks `pool.connect()` and asserts `insertImportedCommentThreads` runs `BEGIN`, inserts every thread and reply with explicit timestamps/resolved/anchor columns, and `COMMIT`s; on error it `ROLLBACK`s. It also mocks `getDocumentKey`, `encryptWithKey`, and `pool.query` to assert `insertVersionAt` includes `created_at` in the INSERT and that `insertVersion` delegates with a `Date`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/persistence.test.ts src/flowdoc/audit-db.test.ts`
Expected: FAIL with missing exports.

- [ ] **Step 3: Implement the helpers**

Create `migrations/0004_flowdoc_transfers.sql` with the versioned migration
runner; do not add DDL to `db.ts`. `audit-db.ts` only writes rows:

```sql
CREATE TABLE IF NOT EXISTS flowdoc_transfers (
  id bigserial PRIMARY KEY,
  request_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('export','import')),
  status text NOT NULL CHECK (status IN ('success','failure','denied')),
  error_code text,
  document_id text,
  bucket text NOT NULL,
  key text,
  actor_id text NOT NULL,
  profile text NOT NULL,
  include_history boolean NOT NULL DEFAULT false,
  format_version integer NOT NULL,
  source_revision bigint,
  archive_sha256 text,
  byte_size bigint,
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS flowdoc_transfers_document_idx
  ON flowdoc_transfers (document_id, created_at DESC);
CREATE INDEX IF NOT EXISTS flowdoc_transfers_actor_idx
  ON flowdoc_transfers (actor_id, created_at DESC);
```

The same migration creates the import staging table:

```sql
CREATE TABLE IF NOT EXISTS flowdoc_imports (
  id text PRIMARY KEY,
  actor_id text NOT NULL,
  idempotency_key text,
  bucket text NOT NULL,
  key text NOT NULL,
  document_id text,
  archive_sha256 text NOT NULL,
  status text NOT NULL CHECK (status IN ('staging','ready','failed')),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS flowdoc_imports_idempotency_idx
  ON flowdoc_imports (actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

`insertImportedCommentThreads` uses one transaction and parameterized inserts; it does not call `createCommentThread` per thread because that loses timestamps and resolved state.

`insertVersionAt` is `insertVersion` with an explicit `created_at` column in the `INSERT ... SELECT`. `getLatestVersion` returns the id plus decrypted state; `listVersionStates` returns all versions up to `limit` in `createdAt ASC, id ASC` order.

`createYStateFromJSON` mirrors `restoreDocumentFromJSON` but offline: create a `Y.Doc`, bind a headless editor, clear the root, append `$parseSerializedNode(child)` for each root child, add a paragraph if empty, and return `Y.encodeStateAsUpdate(doc)`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/persistence.test.ts src/flowdoc/audit-db.test.ts src/seed.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add migrations/0004_flowdoc_transfers.sql packages/server/src/comments-db.ts \
  packages/server/src/history-db.ts packages/server/src/seed.ts \
  packages/server/src/flowdoc/audit-db.ts packages/server/src/flowdoc/audit-db.test.ts \
  packages/server/src/flowdoc/persistence.test.ts
git commit -m "feat(flowdoc): add import persistence helpers and audit table"
```

---

### Task 11: Export service

**Review override:** flush only the target document's history; read document,
comments, assets, and history in a repeatable-read transaction; fetch
`maxHistoryVersions + 1`; preflight size before decrypting; revalidate
bucket/key and token scope before releasing the ZIP; return `409 DocumentMoved`
on a concurrent move.

**Approved-decision overrides (D3/D4):** the preflight checks
`FLOWDOC_EXPORT_MAX_BYTES` — added in this task, not Task 1 — and a
version-count history overage truncates to the latest 200 with
`historyTruncated: true` and a warning instead of failing the export.

**As shipped:** one repeatable-read client is threaded through the existing
read helpers; metadata-only `getLatestVersionMeta`/`listVersionStateMetas`
drive the no-decrypt preflight; assets are read after the snapshot and
SHA-verified; the document location is re-read before return (409
`DocumentMoved`); success/failure audit rows carry the archive hash and exact
byte size. `maxExportBytes` defaults to 250 MiB with a 1 GiB hard cap.

**Files:**
- Create: `packages/server/src/flowdoc/export-service.ts`, `packages/server/src/flowdoc/export-service.test.ts`
- Modify: `packages/server/src/history.ts` (add `flush(documentId)`)
- Modify: `packages/server/src/flowdoc/limits.ts`, `packages/server/src/env.ts`, `.env.example` — add `maxExportBytes` to `FlowdocLimits`, read from `FLOWDOC_EXPORT_MAX_BYTES` (default 262,144,000). This env knob belongs to Task 11; do not add it in Task 1.

**Interfaces:**
- Consumes: `getDocument`, `getLatestVersion`, `getDocumentState`, `listCommentThreads`, `listAssets`, `readAsset`, `listVersionStates`, `readStateAsJSON`, `buildFlowdoc`, `recordFlowdocTransfer`, `HistoryRecorder.flush(documentId)`.
- Produces:
  - `type ExportFlowdocOptions = {profile: FlowdocProfile; includeHistory: boolean; limits: FlowdocLimits}`
  - `exportFlowdoc(history: Pick<HistoryRecorder,'flush'>, documentId: string, options: ExportFlowdocOptions, actor: Actor): Promise<{bytes: Buffer; manifest: FlowdocManifest; filename: string}>`

- [ ] **Step 1: Write the failing export-service tests**

```ts
// packages/server/src/flowdoc/export-service.test.ts
import {describe, expect, it, vi} from 'vitest';
import {exportFlowdoc} from './export-service.js';
import {readFlowdocLimits} from './limits.js';
import {readFlowdocZip} from './zip.js';
import {
  imageThread,
  makeActor,
  makeStoredState,
  mockExportDeps,
  twoAssets,
} from './export-service.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

it('uses the latest history version and records its revision', async () => {
  const deps = mockExportDeps({latestVersion: {id: 42, state: makeStoredState()}});
  const result = await exportFlowdoc(deps.history, '11111111-1111-4111-8111-111111111111', {profile: 'archive', includeHistory: false, limits}, makeActor());
  expect(result.manifest.source.revision).toBe(42);
  expect(result.manifest.source.revisionSource).toBe('history');
  expect(deps.history.flush).toHaveBeenCalledWith(documentId);
});

it('falls back to the stored snapshot and records null revision', async () => {
  const deps = mockExportDeps({latestVersion: null, storedState: makeStoredState()});
  const result = await exportFlowdoc(deps.history, '11111111-1111-4111-8111-111111111111', {profile: 'archive', includeHistory: false, limits}, makeActor());
  expect(result.manifest.source.revision).toBeNull();
  expect(result.manifest.source.revisionSource).toBe('stored');
});

it('includes only referenced assets for content', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}, assets: twoAssets()});
  const result = await exportFlowdoc(deps.history, '11111111-1111-4111-8111-111111111111', {profile: 'content', includeHistory: false, limits}, makeActor());
  expect(result.manifest.assets).toHaveLength(1);
});

it('degrades a missing comment image anchor to text with a warning', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}, comments: [imageThread('missing-asset')]});
  const result = await exportFlowdoc(deps.history, '11111111-1111-4111-8111-111111111111', {profile: 'archive', includeHistory: false, limits}, makeActor());
  expect(result.manifest.warnings).toContain('image comment anchor degraded to text');
});

it('rejects content + includeHistory and missing state', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}});
  await expect(exportFlowdoc(deps.history, '11111111-1111-4111-8111-111111111111', {profile: 'content', includeHistory: true, limits}, makeActor())).rejects.toThrow(/profile/i);
  const empty = mockExportDeps({latestVersion: null, storedState: null});
  await expect(exportFlowdoc(empty.history, '11111111-1111-4111-8111-111111111111', {profile: 'archive', includeHistory: false, limits}, makeActor())).rejects.toThrow(/state/i);
});

it('truncates history over 200 versions with the D4 flag instead of failing', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}, historyVersions: 201});
  const result = await exportFlowdoc(deps.history, '11111111-1111-4111-8111-111111111111', {profile: 'archive', includeHistory: true, limits}, makeActor());
  expect(result.manifest.history.versions).toBe(200);
  expect(result.manifest.warnings).toContain('history truncated to the latest 200 versions');
  const files = await readFlowdocZip(result.bytes, limits);
  const history = JSON.parse(files.get('history.json')!.toString());
  expect(history.historyTruncated).toBe(true);
  expect(history.versions.map((v: {index: number}) => v.index)).toEqual(Array.from({length: 200}, (_, i) => i));
});

it('preflights FLOWDOC_EXPORT_MAX_BYTES before decrypting and names the knob', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}, assetBytes: 300_000_000});
  await expect(exportFlowdoc(deps.history, '11111111-1111-4111-8111-111111111111', {profile: 'archive', includeHistory: false, limits}, makeActor()))
    .rejects.toThrow(/FLOWDOC_EXPORT_MAX_BYTES/);
  expect(deps.readAsset).not.toHaveBeenCalled();
});
```

`export-service.test-helpers.ts` defines `makeActor`, `makeStoredState` (a Yjs state with one block), `twoAssets`, `imageThread`, and `mockExportDeps` (mocks the DB/assets/comments/history modules and returns the `history` stub). Extend `mockExportDeps` with `historyVersions` (ascending version fixtures; the stub returns `maxHistoryVersions + 1` rows when it exceeds the cap) and `assetBytes` (asset metadata byte sizes large enough to trip the preflight), and expose the `readAsset` mock for the preflight assertion.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/export-service.test.ts`
Expected: FAIL with "Cannot find module './export-service.js'".

- [ ] **Step 3: Implement `exportFlowdoc`**

Load `getDocument(documentId)`; if null, `FlowdocError(404, 'NoSuchKey', ...)`. Reject `content` + `includeHistory=true` with `FlowdocError(400, 'InvalidProfileOption', ...)`. Flush only this document's pending history. Read `getLatestVersion`; if present use `readStateAsJSON(version.state)` and `revision = version.id`; else `getDocumentState` and `revision = null`; if both null, `FlowdocError(500, 'InternalStateUnavailable', ...)`.

Read comments; for each image anchor call `getAsset(documentId, assetId)`; if missing, replace the anchor with `{kind:'text'}` and add the warning. Keep the thread. Read assets: `content` uses the document's referenced asset ids; `archive` uses `listAssets(documentId)`. Require every document-referenced asset to be present. For history (D4), fetch `listVersionStates(documentId, limits.maxHistoryVersions + 1)` in ascending order and convert each state with `readStateAsJSON`; if more than `maxHistoryVersions` come back, keep the latest `maxHistoryVersions`, re-index them contiguously from 0, set `historyTruncated: true` on the history file, and add the warning `history truncated to the latest 200 versions` — never fail over version count and never truncate silently. Fail with `HistoryTooLarge` only if the serialized history JSON exceeds `maxHistoryBytes`. If `includeHistory=true` but there are no versions, set `historyIncluded=false` in the build input and add the warning `no history versions available`.

Before reading any asset bytes, preflight the export size (D3): sum the serialized document/comments/history JSON sizes and every planned asset's metadata `byteSize`, and throw `FlowdocError(413, 'PayloadTooLarge', ...)` naming `FLOWDOC_EXPORT_MAX_BYTES` and its configured value if the estimate exceeds `limits.maxExportBytes`. Then for each asset, `readAsset(documentId, id, 'full')`, verify `sha256` matches, and add `{entry, bytes}`. Re-check the built archive against `limits.maxExportBytes` after `buildFlowdoc` with the same 413.

Call `buildFlowdoc` (it is async — it awaits `writeFlowdocZip`), insert the audit row with `kind:'export'`, and return `{bytes, manifest, filename}` where filename is `slugify(manifest.source.title) + '.flowdoc'`.

Extend `readFlowdocLimits` in this task (not Task 1) with `maxExportBytes`, read from `FLOWDOC_EXPORT_MAX_BYTES` with a default of 262,144,000; add the name to `.env.example` with a comment that it bounds exports independently of `FLOWDOC_MAX_BYTES`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/export-service.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/export-service.ts \
  packages/server/src/flowdoc/export-service.test.ts \
  packages/server/src/flowdoc/export-service.test-helpers.ts \
  packages/server/src/flowdoc/limits.ts packages/server/src/env.ts .env.example
git commit -m "feat(flowdoc): export a durable document revision"
```

---

### Task 12: Import service with rollback

**Review override:** create a `flowdoc_imports` staging row (`staging`,
`ready`, `failed`) before writing; hide non-ready documents from every read
surface; stage object storage under temporary keys; commit metadata in one
transaction and activate last; add a startup janitor and scheduled sweep;
record success, failure, and denial audit rows; enforce idempotency keys.

**As shipped:** hidden documents live under the reserved
`__flowdoc_staging__/` key prefix with exact-prefix filters on every read
surface; activation is one fenced transaction (document bucket/key + import
`ready`); idempotency is `(actor, key)` with stored archive hash and
destination checks; failures retain `document_id` for a generation-fenced
janitor retry (60-minute staleness, 15-minute sweep); the import service
accepts `idempotencyKey`/`requestId`.

**Files:**
- Create: `packages/server/src/flowdoc/import-service.ts`, `packages/server/src/flowdoc/import-service.test.ts`

**Interfaces:**
- Consumes: `parseFlowdoc`, `planImport`, `createYStateFromJSON`, `storeProcessedAsset`, `insertImportedCommentThreads`, `insertVersionAt`, `recordFlowdocTransfer`, `deleteAsset`, `hardDeleteAsset`, `deleteDocumentRecord`.
- Produces:
  - `type ImportFlowdocOptions = {bucket: string; key?: string; title?: string; mode: 'new'; includeHistory: boolean; limits: FlowdocLimits; generateId?: () => string; allocateKey?: (title: string) => Promise<string>}`
  - `importFlowdoc(bytes: Buffer, options: ImportFlowdocOptions, actor: Actor): Promise<{document: DocumentSummary; manifest: FlowdocManifest; warnings: string[]}>`

- [ ] **Step 1: Write the failing import-service tests**

```ts
// packages/server/src/flowdoc/import-service.test.ts
import {describe, expect, it, vi} from 'vitest';
import {importFlowdoc} from './import-service.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {makeActor, makeImportBytes, mockImportDeps} from './import-service.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

it('creates a new document with remapped ids and preserved block ids', async () => {
  const deps = mockImportDeps();
  const result = await importFlowdoc(await makeImportBytes({profile: 'archive'}), {
    bucket: 'acme', key: 'contracts/msa', includeHistory: true, mode: 'new', limits,
    generateId: deps.generateId,
  }, makeActor());
  expect(result.document.id).toBe(deps.ids.document);
  expect(deps.storeProcessedAsset).toHaveBeenCalledWith(result.document.id, expect.anything(), expect.objectContaining({assetId: deps.ids.asset}));
  expect(deps.insertImportedCommentThreads).toHaveBeenCalled();
  expect(deps.insertVersionAt).toHaveBeenCalledTimes(3); // 2 archived + 1 current
});

it('rolls back assets and the document when a later asset fails', async () => {
  const deps = mockImportDeps({failAssetAt: 2});
  await expect(importFlowdoc(await makeImportBytes({profile: 'archive', assets: 2}), {
    bucket: 'acme', key: 'contracts/msa', includeHistory: false, mode: 'new', limits,
    generateId: deps.generateId,
  }, makeActor())).rejects.toThrow(/storage/i);
  expect(deps.deleteAsset).toHaveBeenCalledTimes(1);
  expect(deps.hardDeleteAsset).toHaveBeenCalledTimes(1);
  expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(deps.ids.document);
});

it('does not write anything when the destination key exists', async () => {
  const deps = mockImportDeps({createError: new FlowdocError(409, 'KeyAlreadyExists', 'exists')});
  await expect(importFlowdoc(await makeImportBytes({profile: 'archive'}), {
    bucket: 'acme', key: 'contracts/msa', includeHistory: false, mode: 'new', limits,
    generateId: deps.generateId,
  }, makeActor())).rejects.toThrow(/exists/i);
  expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
  expect(deps.insertImportedCommentThreads).not.toHaveBeenCalled();
});

it('skips history when includeHistory is false and warns', async () => {
  const deps = mockImportDeps();
  const result = await importFlowdoc(await makeImportBytes({profile: 'archive', includeHistory: true}), {
    bucket: 'acme', key: 'contracts/msa', includeHistory: false, mode: 'new', limits,
    generateId: deps.generateId,
  }, makeActor());
  expect(result.warnings).toContain('history skipped by request');
  expect(deps.insertVersionAt).toHaveBeenCalledTimes(1); // current only
});

it('rejects replace and merge before parsing', async () => {
  const deps = mockImportDeps();
  for (const mode of ['replace', 'merge'] as const) {
    await expect(importFlowdoc(await makeImportBytes({profile: 'archive'}), {
      bucket: 'acme', key: 'contracts/msa', includeHistory: false, mode: mode as any, limits,
      generateId: deps.generateId,
    }, makeActor())).rejects.toThrow(/mode/i);
  }
  expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
});
```

`import-service.test-helpers.ts` builds a real `.flowdoc` by awaiting the async `buildFlowdoc` (`makeImportBytes` is itself async — always `await` it) and mocks the persistence modules (`createDocumentRecord`/bucket create, `storeProcessedAsset`, `insertImportedCommentThreads`, `insertVersionAt`, `deleteAsset`, `hardDeleteAsset`, `deleteDocumentRecord`, `recordFlowdocTransfer`) plus a deterministic `generateId` sequence. The destination-key test makes the create mock throw a `23505`/`FlowdocError(409)`.

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/import-service.test.ts`
Expected: FAIL with "Cannot find module './import-service.js'".

- [ ] **Step 3: Implement `importFlowdoc`**

Order:
1. Reject `mode !== 'new'` with `FlowdocError(400, 'UnsupportedImportMode', ...)` before parsing.
2. `parseFlowdoc(bytes, limits)`.
3. Resolve `title = options.title ?? parsed.manifest.source.title`; validate 1–200 characters.
4. Resolve `key = options.key ?? await options.allocateKey?.(title)`; if neither, `FlowdocError(400,'InvalidKey',...)`.
5. `planImport(parsed, {title, documentId: options.generateId?.(), generateId: options.generateId})`.
6. `createYStateFromJSON(plan.document)` and create the document row via the bucket-aware helper. If it throws `23505` on `(bucket,key)`, map to `FlowdocError(409,'KeyAlreadyExists',...)`. No assets/comments/history have been written yet.
7. Track `createdAssetIds`. For each planned asset, call `storeProcessedAsset(newDocumentId, processed, {assetId: newId, createdBy: actor.id})`. On failure, roll back.
8. If `plan.comments`, call `insertImportedCommentThreads(newDocumentId, plan.comments.threads)`.
9. If `plan.history` and `includeHistory`, build each version's Yjs state with `createYStateFromJSON` and call `insertVersionAt` with its `createdAt`. Clamp a future `createdAt` to `new Date()` and add `future history timestamp clamped` to warnings. Always append a final `insertVersionAt(newDocumentId, actor, [actor], 'Imported from FlowDoc', currentState, new Date())` so the latest version equals the current document. If history is skipped, insert only the final version and add `history skipped by request` to warnings.
10. Insert the audit row with `kind:'import'`, `source_revision: manifest.source.revision`, `include_history`, byte size, warnings.
11. Return the document summary, manifest, and warnings.

Wrap steps 7–10 in one `try/catch`. Rollback helper: for every created asset, `await deleteAsset(documentId, assetId)` then `await hardDeleteAsset(assetId)`; then `deleteDocumentRecord(documentId)`; log cleanup failures with `console.warn` and rethrow the original error. Ensure a failure in the document creation step does not call rollback for a document that was never created.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc/import-service.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc/import-service.ts \
  packages/server/src/flowdoc/import-service.test.ts \
  packages/server/src/flowdoc/import-service.test-helpers.ts
git commit -m "feat(flowdoc): import new documents with rollback"
```

---

### Task 13: HTTP routes, multipart, OpenAPI, and API tests

**Review override:** reject unauthorized/out-of-prefix requests before consuming
the body; add import/export semaphores with 429/503 and `Retry-After`; enforce
multipart field/body/time limits independent of `Content-Length`; add
`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and attachment
headers; use the revised error codes.

**Approved-decision overrides (D1/D7):** the export route is
capability-gated by profile — `owner` for `archive` (the default, including
history), `read` for `content` — and both routes enforce the per-actor quotas
(import 10/hour, export 30/hour) with 429 and `Retry-After`, audited as
denied attempts.

**As shipped:** maintained `multer@2.5` memory storage (no custom parser);
authorization/quota/semaphore middleware before the body; bounded 100-waiter
queues and 503 `Retry-After`; `Idempotency-Key` and `X-Request-Id` accepted;
codeless 403 maps to `AccessDenied`; D2 headers include `no-store`, `nosniff`,
attachment, and the FlowDoc profile/revision headers.

**Files:**
- Create: `packages/server/src/flowdoc-routes.ts`, `packages/server/src/flowdoc-routes.test.ts`
- Modify: `packages/server/src/api.ts`, `packages/server/src/openapi.test.ts`, `docs/openapi.json`

**Interfaces:**
- Consumes: `exportFlowdoc`, `importFlowdoc`, `requireDocumentAccess`, the bucket-slice write authorization and key allocation helpers, `HistoryRecorder`.
- Produces:
  - `mountFlowdocRoutes(app: express.Express, deps: {history: HistoryRecorder}): void`
  - `GET /api/documents/:id/export`
  - `POST /api/buckets/:bucket/documents/import`

- [ ] **Step 1: Write the failing route tests**

```ts
// packages/server/src/flowdoc-routes.test.ts
import type {Server} from 'node:http';
import express from 'express';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import {mountFlowdocRoutes} from './flowdoc-routes.js';
import {FlowdocError} from './flowdoc/errors.js';

const exportFlowdoc = vi.fn(async () => ({bytes: Buffer.from('PK'), manifest: {profile: 'archive'}, filename: 'doc.flowdoc'}));
const importFlowdoc = vi.fn(async () => ({document: {id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}, manifest: {}, warnings: []}));
vi.mock('./flowdoc/export-service.js', () => ({exportFlowdoc}));
vi.mock('./flowdoc/import-service.js', () => ({importFlowdoc}));
vi.mock('./auth.js', () => ({
  requireDocumentAccess: vi.fn(async () => ({actor: {id: 'u1', name: 'Ada'}})),
  requireBucketWrite: vi.fn(async () => ({actor: {id: 'u1', name: 'Ada'}})),
}));

it('exports a ZIP with the documented headers', async () => {
  const response = await fetch(`${baseUrl}/api/documents/11111111-1111-4111-8111-111111111111/export?profile=content`);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/zip');
  expect(response.headers.get('x-flowdoc-profile')).toBe('content');
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from('PK'));
});

it('returns 400 for content + includeHistory', async () => {
  const response = await fetch(`${baseUrl}/api/documents/11111111-1111-4111-8111-111111111111/export?profile=content&includeHistory=true`);
  expect(response.status).toBe(400);
  expect((await response.json()).code).toBe('InvalidProfileOption');
});

it('imports a multipart file and returns 201', async () => {
  const form = new FormData();
  form.set('file', new Blob([Buffer.from('PK')], {type: 'application/zip'}), 'doc.flowdoc');
  form.set('key', 'contracts/msa');
  form.set('mode', 'new');
  const response = await fetch(`${baseUrl}/api/buckets/acme/documents/import`, {method: 'POST', body: form});
  expect(response.status).toBe(201);
  expect(importFlowdoc).toHaveBeenCalledWith(expect.any(Buffer), expect.objectContaining({bucket: 'acme', key: 'contracts/msa'}), expect.anything());
});

it('rejects replace and missing files', async () => {
  const replace = new FormData();
  replace.set('file', new Blob([Buffer.from('PK')]), 'doc.flowdoc');
  replace.set('mode', 'replace');
  expect((await fetch(`${baseUrl}/api/buckets/acme/documents/import`, {method: 'POST', body: replace})).status).toBe(400);
  expect((await fetch(`${baseUrl}/api/buckets/acme/documents/import`, {method: 'POST', body: new FormData()})).status).toBe(400);
});

it('rejects duplicate file parts', async () => {
  const form = new FormData();
  form.append('file', new Blob([Buffer.from('PK')]), 'a.flowdoc');
  form.append('file', new Blob([Buffer.from('PK')]), 'b.flowdoc');
  expect((await fetch(`${baseUrl}/api/buckets/acme/documents/import`, {method: 'POST', body: form})).status).toBe(400);
});
```

Start a local Express server like `docs-http.test.ts` does. Add a test that `importFlowdoc` rejecting `FlowdocError(409,'KeyAlreadyExists')` maps to 409. Add a test where the bucket-auth mock rejects with `FlowdocError(403,'AccessDenied')` and assert the response is 403 and `importFlowdoc` was not called (authorization ran before multer). The `vi.mock('./auth.js')` factory must expose the bucket-slice helper's actual name; rename `requireBucketWrite` in the mock and route together if that slice chose a different name.

Also add approved-decision tests: a `read`-only actor exporting `archive` gets 403 and `exportFlowdoc` is not called, while the same actor exporting `content` succeeds (D1); the 11th import or 31st export by one actor within an hour returns 429 with a `Retry-After` header and a denied audit row (D7); and the export response carries `Cache-Control: no-store` alongside the existing header assertions (D2).

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/flowdoc-routes.test.ts`
Expected: FAIL with "Cannot find module './flowdoc-routes.js'".

- [ ] **Step 3: Implement the routes**

`mountFlowdocRoutes` creates a `multer({storage: multer.memoryStorage(), limits: {fileSize: limits.maxBytes, files: 1, fields: 8, parts: 12}}).single('file')` and a `Router`. Register the import route as `router.post(path, authorizeImport, upload.single('file'), handler)`: authorization must run before multer reads the body, so an unauthorized caller cannot force a 100 MiB parse. `authorizeImport` calls the bucket helper, rejects a `doc` claim, and stores the claims in `res.locals.flowdocClaims`.

Export handler:
- parse `profile` (default `archive`) and `includeHistory` (default false) first
- authorize by profile (D1): `requireDocumentAccess(req, id, profile === 'archive' ? 'owner' : 'read')`; a `read`-only actor requesting `archive` gets 403 `AccessDenied`, and out-of-scope ids stay 404 for anti-enumeration
- check the export quota (D7): at most 30 exports/hour/actor, counted from recent `flowdoc_transfers` rows (exclude rows denied for quota exhaustion so a 429 storm cannot extend the lockout); over quota → 429 with `Retry-After`, recorded as a denied audit attempt
- reject content+history with `FlowdocError(400,'InvalidProfileOption',...)`
- call `exportFlowdoc(deps.history, id, {profile, includeHistory, limits}, claims.actor)`
- set `Content-Type`, `Content-Length`, `Content-Disposition` (ASCII + `filename*`), `Cache-Control: no-store`, `X-FlowDoc-Format-Version`, `X-FlowDoc-Profile`, `X-FlowDoc-Revision` (empty when null), `X-Content-Type-Options: nosniff`
- `res.status(200).end(bytes)`

Import handler:
- call the bucket-slice write authorization helper with `:bucket`; reject `doc` claims
- check the import quota (D7): at most 10 imports/hour/actor, counted like the export quota; over quota → 429 with `Retry-After`, recorded as a denied audit attempt
- require `req.file` with `FlowdocError(400,'MissingFile',...)`
- read `mode` (default `new`), `key`, `title`, `includeHistory` (default true)
- build `allocateKey` from the bucket-slice helper
- call `importFlowdoc(file.buffer, {bucket, key, title, mode, includeHistory, limits, allocateKey}, claims.actor)`
- `res.status(201).json(result)`

Map `MulterError` `LIMIT_FILE_SIZE` to 413 `PayloadTooLarge`; `LIMIT_UNEXPECTED_FILE`/`LIMIT_PART_COUNT`/field errors to 400 `InvalidMultipart`. Add the `code` field to the shared error response if the buckets slice has not already.

In `api.ts`, import `mountFlowdocRoutes` and call it after the document routes, before the error handler:

```ts
mountFlowdocRoutes(app, {history});
```

Update `openapi.test.ts` to scan both `./api.ts` and `./flowdoc-routes.ts` and to match `(?:app|router)\.(get|post|put|patch|delete)`.

Add the two paths and the `FlowDoc` tag to `docs/openapi.json`: export with query parameters and a `200 application/zip` binary response; import with `multipart/form-data` (`file` binary, `key`, `title`, `mode`, `includeHistory`) and a `201 FlowdocImportResponse`. Add `FlowdocManifestSummary`, `FlowdocImportResponse`, and `FlowdocTransferError` schemas.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/flowdoc-routes.test.ts src/openapi.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/flowdoc-routes.ts packages/server/src/flowdoc-routes.test.ts \
  packages/server/src/api.ts packages/server/src/openapi.test.ts docs/openapi.json
git commit -m "feat(flowdoc): add export and multipart import routes"
```

---

### Task 14: MCP tools and generated reference

**Review override:** the total is 17 tools, not 16; add smoke invocations for
both new tools; create temp directories `0700`, files `0600`, use no-follow
reads/atomic overwrite, and delete them after use.

**Files:**
- Modify: `packages/mcp/src/api.ts`, `packages/mcp/src/server.ts`, `packages/mcp/src/mcp-docs.test.ts`, `packages/server/src/docs-http.test.ts`, `scripts/mcp-smoke.mjs`, `docs/mcp-tools.json`

**Interfaces:**
- Consumes: the existing `CollabApiClient` header/auth setup, Node global `FormData`/`Blob`, `node:fs/promises`, `node:os`, `node:path`.
- Produces:
  - `private requestRaw(method, path, init?): Promise<Response>` — same base URL, bearer token, actor headers, timeout, and error description as `request`, but returns the raw `Response`.
  - `private requestForm(path, form: FormData): Promise<Response>` — POST without a JSON `Content-Type` so the runtime sets the multipart boundary.
  - `CollabApiClient.exportFlowdoc(documentId, options): Promise<{bytes: Uint8Array; filename: string; profile: string; revision: number | null}>`
  - `CollabApiClient.importFlowdoc(input): Promise<FlowdocImportResult>`
  - MCP tools `export_flowdoc` and `import_flowdoc`.

**As shipped:** 17 tools; import/export temp paths use `O_NOFOLLOW` + `fstat`,
0600 files, atomic overwrite, and cleanup on failure; manifest inflation is
bounded by the 256 KiB cap with `maxOutputLength`; `import_flowdoc` accepts an
optional `idempotencyKey` and forwards it as the header.

- [ ] **Step 1: Write the failing MCP tool test**

```ts
// packages/mcp/src/mcp-docs.test.ts (add)
import {collectToolManifest} from './tool-manifest.js';

it('publishes the FlowDoc tools with their required inputs', async () => {
  const manifest = await collectToolManifest();
  const names = manifest.tools.map((tool) => tool.name);
  expect(names).toContain('export_flowdoc');
  expect(names).toContain('import_flowdoc');
  const exportTool = manifest.tools.find((tool) => tool.name === 'export_flowdoc')!;
  expect(exportTool.inputSchema).toMatchObject({required: ['documentId']});
  const importTool = manifest.tools.find((tool) => tool.name === 'import_flowdoc')!;
  expect(importTool.inputSchema).toMatchObject({required: ['filePath']});
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/mcp -- src/mcp-docs.test.ts`
Expected: FAIL because the tools are not registered.

- [ ] **Step 3: Implement the MCP client methods and tools**

`CollabApiClient.exportFlowdoc`:
- `GET /api/documents/:id/export?profile=…&includeHistory=…` with `Accept: application/zip`.
- Return `new Uint8Array(await response.arrayBuffer())`, filename from `Content-Disposition` (fallback `document.flowdoc`), profile and revision from headers.
- Reuse `describeBody` for non-2xx errors.

`CollabApiClient.importFlowdoc`:
- `FormData` with `file` as `new Blob([bytes], {type:'application/zip'})`, plus optional `key`, `title`, `bucket`, `mode`.
- POST to `/api/buckets/:bucket/documents/import` when `bucket` is supplied; otherwise fail with a clear message that `bucket` is required by the bucket routes (or use `COLLAB_BUCKET`).
- Return the parsed JSON.

`export_flowdoc` tool:
- Input: `documentId` (required), `profile` enum default `archive`, `includeHistory` boolean default false, `outputPath` optional, `overwrite` boolean default false.
- Write bytes with `writeFile` using flag `wx` unless `overwrite`; create parent directories? No, require the parent to exist.
- Return a text summary with the absolute path, byte size, SHA-256 (`node:crypto`), profile, revision, and asset/comment/history counts.

`import_flowdoc` tool:
- Input: `filePath` (required), `bucket` optional, `key` optional, `title` optional, `mode` enum `new` default `new`.
- `stat` the file and reject > 100 MiB before reading; read with `readFile`; call `importFlowdoc`.
- Return the new document id/address, manifest summary, and warnings.

Descriptions must state: `.flowdoc` is a ZIP with a Lexical state; `content` omits comments/history; `archive` includes comments and optional history; export writes a local file.

Update `docs-http.test.ts` and `scripts/mcp-smoke.mjs` from 15 to 17, and add
smoke invocations for both new tools. Run `npm run docs:mcp`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/mcp -- src/mcp-docs.test.ts`
Run: `npm test -w @lexical-collab/server -- src/docs-http.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/mcp/src/api.ts packages/mcp/src/server.ts packages/mcp/src/mcp-docs.test.ts \
  packages/server/src/docs-http.test.ts scripts/mcp-smoke.mjs docs/mcp-tools.json
git commit -m "feat(mcp): add FlowDoc export and import tools"
```

---

### Task 15: Documentation, smoke test, and final verification

**Files:**
- Modify: `docs/API.md`, `README.md`, `docs/embedding-guide.html`, `docs/DECISION_LOG.md`, root `package.json`
- Create: `scripts/flowdoc-smoke.mjs`, `docs/flowdoc-runbook.md`

**As shipped:** the runbook lives at
`docs/runbooks/flowdoc-import-export.md`; `scripts/ci.mjs` starts the built
server against disposable Postgres and runs `smoke:flowdoc`; README records
17 tools and the verified root/CI test counts; D20 records the FlowDoc
decision.

**Interfaces:**
- Consumes: the running server from `npm run dev:server` or `npm run e2e:infra:up`.
- Produces: a documented FlowDoc surface and a `smoke:flowdoc` script.

- [ ] **Step 1: Write the smoke script**

`scripts/flowdoc-smoke.mjs`:
1. Reads `COLLAB_API_URL` and `COLLAB_API_TOKEN`.
2. Creates a document, uploads a small PNG, inserts an image and a host anchor, and creates a text comment thread.
3. Exports `profile=archive` and `profile=content`.
4. Imports the archive into a new key; asserts the new id differs, block ids match, comments exist, and the image fetches.
5. Imports the content archive; asserts no comments and no `markIds` in `document.json`.
6. Tampers with `document.json` in a copy of the archive; asserts 422 and no document created.
7. Deletes the created documents.

Read and rebuild the ZIP with `yauzl` (already a server dependency). Resolve it with `createRequire` against `packages/server/package.json` so the script works whether or not npm hoists it to the root. Write small `readZip` and `patchZip` helpers in the script; do not shell out to `unzip`.

- [ ] **Step 2: Add the script and docs**

Root `package.json`:

```json
"smoke:flowdoc": "node scripts/flowdoc-smoke.mjs"
```

`docs/API.md`: add a `## FlowDoc export and import` section with the two routes, the profile table, the manifest example, limits, and error codes.

`README.md`: add the commands and a short "Backups and templates" paragraph under the API section.

`docs/embedding-guide.html`: add a "Templates and backups (.flowdoc)" section explaining the two profiles, that archives are plaintext, and that host anchor refs are opaque.

`docs/DECISION_LOG.md`: add D20 "FlowDoc is a Lexical-state ZIP with two profiles" with the core calls (no Markdown, content strips marks, archive keeps comments, history opt-in, new ids on import, block ids preserved).

`docs/flowdoc-runbook.md`: the operator runbook required by the review and the approved decisions. It must cover:

- the DLP warning that `.flowdoc` archives are plaintext (D2): no
  encryption-at-rest once exported, handle like any sensitive file;
- env knobs, including `FLOWDOC_MAX_BYTES` and `FLOWDOC_EXPORT_MAX_BYTES`
  (default 250 MiB), and the note that image-heavy documents above the export
  ceiling are not backup-able until streaming export lands (D3);
- restore with document-id rotation (D5): delete or move aside the existing
  key, import, re-issue `doc`-claim tokens and bookmarks; `replace` is v1.1;
- failed-import cleanup and rollback (staging sweep/janitor, manual cleanup);
- audit retention of 365 days by default and transfer-failure alerts routed
  to the existing operations/on-call channel once configured (D6 — operational
  TODO: the destination must be configured before production);
- the per-actor quotas (import 10/hour, export 30/hour) and the 429
  `Retry-After` behavior (D7);
- RPO 24h / RTO 4h targets, the restore drill cadence, and that quotas and
  targets are revisited after load testing (D7).

- [ ] **Step 3: Run the docs and smoke checks**

Run: `npm run docs:mcp:check`
Run: `npm run typecheck`
Run: `npm test`
Run: `npm run build`
Run: `npm run e2e:infra:up` then `npm run smoke:flowdoc`
Run: `mise run ci`
Expected: all PASS; `smoke:flowdoc` prints the import/export round-trip and tamper rejection.

- [ ] **Step 4: Commit**

```bash
git add docs/API.md README.md docs/embedding-guide.html docs/DECISION_LOG.md \
  docs/flowdoc-runbook.md package.json scripts/flowdoc-smoke.mjs
git commit -m "docs(flowdoc): document profiles, limits, and backup workflow"
```

---

## Self-Review

**Spec coverage**

| Spec section | Tasks |
| --- | --- |
| Container layout, ZIP rules | 2, 6, 7 |
| Manifest schema and checksums | 3, 6, 7 |
| Document schema, node state, marks | 4, 6, 8 |
| Comments schema | 5, 8 |
| History schema | 5, 8, 10, 11, 12 |
| Profiles | 3, 6, 8 |
| Export semantics / durable revision | 11 |
| Import semantics / `new` mode | 12 |
| Id remapping | 8 |
| Validation and security | 2, 3, 4, 5, 7, 12, 13 |
| API surface | 13 |
| MCP tools | 17 |
| CLI (deferred) | Spec only; no task by design |
| Versioning/compatibility | 1, 3, 4, 7 |
| Migration/rollout | 10, 15 |
| Tests / acceptance | All tasks; 15 runs the full gate |

**Type consistency**

- `FlowdocLimits` field names are used identically in tasks 1, 2, 5, 6, 7, 11, 12.
  `maxExportBytes` is deliberately absent from Task 1's list and is added by
  Task 11 with `FLOWDOC_EXPORT_MAX_BYTES` (D3); do not move it earlier.
- `FlowdocCommentThread`/`FlowdocCommentsFile` are the only comment types; `remapComments` and `insertImportedCommentThreads` both use them.
- `FlowdocHistoryVersion`/`FlowdocHistoryFile` are the only history types; `remapHistory`, `insertVersionAt`, and the import service use them.
- `DocumentValidationOptions`/`DocumentValidationResult` are defined in Task 4 and consumed by Tasks 6, 7, and 5.
- `ImportPlan` is defined in Task 1 and produced by Task 8, consumed by Task 12.
- `storeProcessedAsset`, `insertImportedCommentThreads`, `insertVersionAt`, `getLatestVersion`, and `listVersionStates` signatures are fixed in Tasks 9/10 and used in Tasks 11/12.

**Review Focus tests**

1. Key conflict: Task 12 `does not write anything when the destination key exists`; Task 13 409 mapping.
2. Unknown optional feature / `$` state: Task 3 optional-feature warning; Task 4 `preserves block ids and unknown $ state`.
3. Orphan marks/threads: Task 8 `warns about orphan marks and threads without failing`.
4. Empty/truncated/duplicate upload: Task 2 empty/truncated; Task 13 duplicate file parts.
5. Rollback: Task 12 `rolls back assets and the document when a later asset fails`.

**Proportion**

The plan is longer than the spec because it carries exact file paths, signatures, and test assertions across 15 independently testable tasks. Implementation bodies are intentionally omitted; each code step names the signature and the exact values the tests pin.
