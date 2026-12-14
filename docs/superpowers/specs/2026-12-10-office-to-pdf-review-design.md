# Office to PDF review — design

**Date:** 2026-12-10
**Status:** draft for approval
**Supersedes:** `2026-12-10-office-readonly-review-design.md` (client-side
`@silurus/ooxml` Option 2).
**Scope:** convert `.docx` and `.pptx` to PDF with an on-prem commercial engine,
then review the PDF with FlowDoc’s existing viewer, annotations, and comments.
No Office editing, saving, or round-tripping.

## Intent

FlowDoc review currently works for text and PDF. Teams also receive Word and
PowerPoint files that need review inside the same document. The client-side
parser option was rejected because the library is young, large, and would make
fidelity depend on each reviewer’s browser and fonts.

Maximum fidelity is the priority. That means a commercial on-prem conversion
engine with licensed fonts, not a from-scratch converter, not LibreOffice, and
not a browser parser. The converted PDF becomes the review artifact; the
original Office file stays available for download.

## Goals

- Accept `.docx` and `.pptx` as document assets.
- Convert them to PDF server-side in an isolated worker using a commercial SDK
  and a versioned licensed font pack.
- Review the converted PDF with the existing PDF viewer: text layer, zoom,
  find, thumbnails, annotations, document-wide comments, mobile bottom sheet.
- Keep the original Office file immutable, encrypted, and downloadable.
- Show conversion progress, failure, and retry states.
- Reuse the PDF comment numbering, rail, replies, resolve, SSE, and audit.
- Fail closed on unsupported or hostile Office files.
- Measure fidelity against a reviewed corpus before enabling production.
- Keep the conversion engine behind an interface so a vendor can be replaced.

## Non-goals

- Editing, saving, or round-tripping DOCX/PPTX.
- XLSX, legacy `.doc`/`.ppt`, ODT/ODP, macro-enabled files, or embedded OLE.
- Client-side Office rendering. No Office parser ships to the browser.
- A new Lexical/canonical Office block in Phase 1. Office review is asset-card
  only; an in-editor block is a later change.
- Merging Office-native comments into FlowDoc threads. Extracting them as a
  read-only side list is optional.
- Pixel-identical output for every document. Fidelity is measured on a corpus.
- Physical iPad support or a production-readiness claim.
- Replacing the PDF pipeline or the PDF security gate.
- Cross-file comment migration when an asset is replaced. Assets are immutable.

## Approaches considered

1. **Client-side `@silurus/ooxml` (previous design).** No server conversion and
   text selection, but the library is young, large, and fidelity depends on
   browser fonts and CPU. Rejected for the maximum-fidelity goal.
2. **Open-source server conversion (LibreOffice, OnlyOffice, Collabora).**
   Mature and self-hosted, but layout drift and font substitution are common,
   and the services are large C/C++ attack surfaces. Rejected for maximum
   fidelity, not for security alone.
3. **Commercial on-prem SDK (chosen).** Highest practical fidelity, explicit
   font control, no Microsoft Office install, no document leaves our
   infrastructure. Cost and vendor lock-in are the tradeoffs.
4. **Custom Rust/Go converter.** Rejected. DOCX/PPTX layout is a multi-year
   fidelity project; a new converter would be worse than the commercial SDK.

The worker language does not decide fidelity. Commercial SDKs are primarily
.NET/Java. The queue and orchestration can be Go, Rust, or Node, but the
conversion process is a .NET or Java sidecar. The initial implementation is a
.NET 8 worker because Aspose.Words/Aspose.Slides and Syncfusion are first-class
there; the converter interface keeps an Apryse/Java implementation possible.

## Vendor gate

No vendor is committed until a bake-off passes.

- **Primary:** Aspose.Words + Aspose.Slides for .NET. Separate Word and
  PowerPoint layout engines, custom font folders, PDF export, and on-prem
  licensing.
- **Challenger:** Apryse Office SDK. Direct DOCX/XLSX/PPTX to PDF without
  Microsoft Office; strong font guidance.
- **Budget challenger:** Syncfusion DocIORenderer + Presentation to PDF.
  Custom font registration and lower licensing cost.

The bake-off uses the same corpus and acceptance thresholds as the release
gate. It must also confirm offline licensing, no telemetry, CVE response, and
font-folder support. Production stays disabled until a winner is chosen and
licensed.

## Architecture

### Upload and job flow

1. Client uploads the Office file to `POST /api/documents/:id/assets`.
2. The server sniffs the MIME type and runs OOXML preflight in the existing
   isolated asset parser with a hard deadline.
3. The original bytes are stored encrypted as the Office asset.
4. A durable `office_conversion_jobs` row is inserted with an idempotency key
   (`assetId + engineVersion + fontPackVersion`) and state `queued`.
5. An external runner leases the job, opens a disposable sandbox, streams the
   decrypted Office bytes in over stdin or an anonymous tmpfs, and receives the
   PDF over stdout or tmpfs.
6. The runner encrypts and stores the derivative through the existing asset
   storage path, then runs PDF validation and sanitization before marking the
   job `succeeded`.
7. The asset exposes the status; the UI opens the derivative in the existing
   PDF viewer. If conversion fails, the UI offers the original download and no
   review surface.

Job states: `queued`, `running`, `succeeded`, `failed`, `dead`. Retries are
bounded and idempotent. A failed job keeps a typed error code and a bounded
diagnostic, never the document content.

### Runner and sandbox topology

The database and object storage are never reachable from inside the sandbox.

- A small `office-conversion-runner` process (Go, Rust, or Node) runs on the
  conversion host. It leases jobs from Postgres, decrypts the Office bytes,
  spawns a disposable .NET container (or a locked-down child process), streams
  plaintext in, and reads the PDF out.
- The sandbox has no network, no database credentials, no object-store
  credentials, and no license phone-home. It sees only the job spec, the input
  bytes, and the read-only font pack.
- The runner runs PDF validation and sanitization outside the sandbox, then
  encrypts and stores the derivative. Plaintext never lands on shared disk;
  tmpfs and anonymous pipes are torn down with the job.
- The sandbox is one job per container where the platform supports it. If a
  long-lived worker is used, it must still isolate each job with a fresh
  process and a fresh tmpfs, and the design must say so explicitly.

### Conversion service

New service at `services/office-converter`, shipped as a container:

- .NET 8 worker using the selected commercial SDK.
- A converter interface (`IOfficeConverter`) isolates vendor code.
- No network access. The SDK license is verified offline.
- Read-only root filesystem, non-root user, tmpfs work directory, seccomp and
  AppArmor profiles, CPU/memory/wall-clock limits, process-tree kill.
- One job per process where practical; otherwise one job per fresh process and
  tmpfs.
- Licensed fonts mounted read-only from a versioned font pack.
- Output capped by file size, page count, and wall-clock time.
- License key injected from a secret, never logged.

The service is not exposed publicly. Only the queue worker can submit jobs.

### PDF validation and sanitization

The converted PDF is untrusted output from an untrusted input. Before storage:

- Verify PDF magic, parse with the existing PDF preflight, and enforce page,
  byte, and structural caps.
- Reject or strip JavaScript, launch actions, embedded files, attachments,
  external links, and form actions.
- Keep the text layer when it is usable; record text-layer coverage.
- Store a SHA-256, page count, engine version, font-pack version, and warnings.

The existing PDF active-content and resource gates remain in force.

### Review surface

The derivative is a normal PDF asset for the viewer:

- Existing `PdfViewer`, text layer, annotations, comments, find, thumbnails,
  numbering, and mobile sheet.
- Comments use the existing `kind: 'pdf'` anchor against the derivative asset
  and annotation. No new Office anchor kind is needed.
- The main comments panel labels the thread with the original Office asset name
  and page, and opens the derivative at that page.
- The original Office file is downloadable next to the review.
- The UI states clearly that the PDF is a rendered review copy and the original
  is authoritative.

Office-native comments are optional. If the SDK exposes them cheaply, show them
in a read-only "From the file" list; do not merge them into FlowDoc threads.

### Immutability, current derivative, and deletion

- The Office asset and its PDF derivative are immutable.
- Phase 1 has exactly one current `review_pdf` derivative per Office asset,
  enforced by a unique partial index on `source_asset_id` where
  `derivative_kind = 'review_pdf'`.
- A failed/dead job can be retried by resetting the same job row and incrementing
  `attempts`; it does not create a second derivative. The idempotency key
  includes a `conversion_generation` that starts at 1 and increments only for an
  explicit repair.
- Phase 1 does not replace a ready derivative. An engine/font upgrade or a
  repair that would change the PDF requires a new Office asset, so comments are
  never silently re-anchored or orphaned.
- A new Office upload is a new asset with new comments.
- Derivatives are hidden from the normal asset list; the Office asset exposes
  the derivative through `conversion.derivativeAssetId`.
- The derivative cannot be deleted through the normal asset DELETE endpoint.
  Deleting the Office asset explicitly deletes the derivative, jobs, and
  comments in one server-side transaction. The schema does not rely on
  `comment_threads.asset_id` cascades, because that column has no foreign key.
- Asset soft-delete/crypto-shred and restore must preserve or restore the
  Office/derivative pair together; comments stay with the derivative.

## Data model

### Assets

Extend `AssetMimeType` with:

- `application/vnd.openxmlformats-officedocument.wordprocessingml.document`
- `application/vnd.openxmlformats-officedocument.presentationml.presentation`

Office rows have `width`/`height` nullable, a general `display_name` column,
and an `office_metadata` JSON:

```ts
type OfficeAssetMetadata = {
  format: 'docx' | 'pptx';
  pageCountHint: number | null; // docProps/app.xml <Pages>
  slideCountHint: number | null; // presentation.xml sldIdLst
};
```

`display_name` is populated from the upload request (a `Content-Disposition`
filename or a bounded `X-File-Name` header) and falls back to `Untitled`. It
drives the file card, the review title, and the comments-panel label. Existing
assets get a backfill from their current identifier.

### Derivatives

The converted PDF is a normal `document_assets` row so the existing PDF
viewer, annotation API, comment anchors, and preflight work unchanged. Add:

```sql
ALTER TABLE document_assets
  ADD COLUMN source_asset_id text REFERENCES document_assets(id) ON DELETE CASCADE,
  ADD COLUMN derivative_kind text CHECK (derivative_kind IN ('review_pdf')),
  ADD COLUMN derivative_metadata jsonb;
```

`derivative_metadata`:

```ts
type OfficeDerivativeMetadata = {
  engine: string;
  engineVersion: string;
  fontPackVersion: string;
  warnings: string[];
  textLayerCoverage: number | null;
};
```

The derivative row has `mime_type = 'application/pdf'`, a populated page count,
and the usual encrypted storage, SHA-256, and PDF metadata. It is served and
annotated exactly like any other PDF asset. The original Office row has
`source_asset_id = NULL`; the derivative points at it.

### Conversion jobs

New `office_conversion_jobs` table:

```sql
id                  text primary key,
asset_id            text not null references document_assets(id) on delete cascade,
state               text not null check (state in ('queued','running','succeeded','failed','dead')),
attempts            integer not null default 0,
lease_owner         text,
lease_expires_at    timestamptz,
idempotency_key     text not null unique,
engine_version      text not null,
font_pack_version   text not null,
error_code          text,
error_detail        text,
started_at          timestamptz,
finished_at         timestamptz,
created_at          timestamptz not null default now()
```

Workers lease with `FOR UPDATE SKIP LOCKED`; expired leases return to `queued`.
The table is durable and auditable without introducing another queue service.

### Audit and limits

Generalize the PDF audit table to `asset_audit_events` with `asset_kind`
(`pdf`, `docx`, `pptx`) and preserve existing rows. Audit upload, conversion
start/success/failure, derivative download, and comment actions.

Limits:

- Office upload: 25 MiB
- converted PDF derivative: 50 MiB, with a separate `DERIVATIVE_MAX_BYTES`
  class
- user-uploaded PDF: 15 MiB, unchanged
- pages: 500
- slides: 300
- conversion wall clock: 120 s
- one active job per asset; quotas are per deployment and per document, since
  there is no tenant/org model

The derivative cap is a security-envelope change: extend the PDF threat model
and preflight for derivative rows, document the higher browser memory budget,
and keep the 15 MiB cap for direct PDF uploads. If the derivative exceeds
50 MiB or the page cap, the conversion fails closed and the original Office
file remains downloadable.

## API and UI

- Upload returns the Office asset with
  `conversion: {state, derivativeAssetId?}`.
- `GET /api/documents/:id/assets/:assetId` includes conversion status and the
  derivative asset ID.
- `GET /api/documents/:id/assets/:derivativeAssetId` streams the ready PDF
  through the existing PDF asset endpoint with PDF-safe headers.
- `GET /api/documents/:id/assets/:assetId/review` resolves the derivative and
  returns `302` to the derivative asset, or `409` while not ready.
- `POST /api/documents/:id/assets/:assetId/conversion/retry` is owner/admin
  only and only for `failed`/`dead` jobs.
- Status updates use the existing SSE channel or short polling. Comments SSE is
  unchanged.
- The Office asset card on the existing review page shows a file card: format
  icon, display name, size, page/slide hint, and `Converting…`, `Ready`, or
  `Preview unavailable`. It never parses the file in the browser.
- Phase 1 does not add a new Lexical/editor node or canonical block. Office
  review is asset-card-only. Embedding an Office card inside the editor is a
  later change with its own canonical/archive/MCP work.
- `Ready` opens the PDF viewer. `Preview unavailable` offers the original
  download and a retry for owners/admins.

### Archive export/import

- Export the original Office asset bytes, `display_name`, `office_metadata`,
  and the current derivative PDF bytes plus `derivative_metadata`.
- Comments remain PDF anchors on the derivative; import preserves asset and
  thread IDs.
- If a ready derivative exists, include it. If not, export the original and
  enqueue conversion on import.
- No `lce-office` node is introduced in Phase 1, so no canonical node registry
  change is required.

## Security

### Preflight before conversion

- ZIP magic, central directory, `[Content_Types].xml`, exactly one main part.
- Reject CFB/encrypted containers, macros, `vbaProject.bin`, ActiveX, OLE,
  embedded packages, and external relationships except hyperlinks.
- Enforce entry count, per-entry and total inflated bytes, compression ratio,
  XML depth, and entity expansion limits.
- Run in the isolated asset parser with the existing admission queue, timeout,
  crash containment, and typed errors.

### Sandbox during conversion

The commercial SDK is still parsing hostile input. The sandbox is mandatory:
no network, no cloud metadata access, read-only root, non-root, tmpfs, seccomp,
AppArmor, cgroup limits, one job per process, and a hard kill.

### Fonts

Maximum fidelity requires licensed fonts. The font pack is a separate,
versioned artifact:

- License the fonts used by the corpus and expected customers; do not
  redistribute Microsoft fonts without a server license.
- Mount the pack read-only into the sandbox and configure the SDK font folders.
- Record the font-pack version on every derivative.
- Report missing/substituted fonts per conversion; surface a warning when the
  layout may differ.
- Embedded document fonts are used only when their license permits server use.
- Metric-compatible open fonts are a fallback, not the fidelity target.

### Output

- Strip active content and external links from the PDF.
- Validate with the existing PDF preflight and active-content rules.
- Never serve the original Office file inline; download only.
- Audit every conversion and derivative read.

## Fidelity gate

Add an Office release gate, separate from PDF R1–R6:

- **O1 corpus:** 30–50 DOCX/PPTX files covering fonts, tables, images, charts,
  SmartArt, equations, headers/footers, footnotes, text boxes, RTL, long
  documents, and large decks.
- **O2 reference:** PDFs produced from the same files in Microsoft Office with
  the licensed font pack.
- **O3 acceptance:** exact page/slide count; no missing text; text-layer
  coverage threshold; visual diff within tolerance; no crashes; no active
  content; conversion success rate and p95 latency targets.
- **O4 licensing:** vendor license, font licenses, and third-party notices
  reviewed.
- **O5 security:** hostile-file suite, sandbox escape checks, and output
  sanitization.

No production enablement until O1–O5 pass and the corpus is human-reviewed.

## Operations

- Worker pool sized by queue depth and p95 conversion time; one job per worker
  process initially.
- Retries with backoff; dead-letter after the attempt cap; alert on queue age,
  failure rate, and conversion latency.
- Metrics: queue depth, active workers, conversion seconds, output pages,
  output bytes, font substitutions, failure codes, per-document usage.
- Cost controls: per-document conversion quota, max file size, max pages/slides.
- Engine/font upgrades are staged, versioned, and re-run against the corpus
  before rollout.

## Rollout

1. **Vendor bake-off (Phase 0 prerequisite, not the build plan):** assemble a
   20-file starter corpus from public or synthetic fixtures with permission;
   run Aspose vs Apryse vs Syncfusion in the sandbox with the licensed fonts;
   choose the winner and confirm offline licensing. The full 30–50 file O1
   corpus is a release gate and needs customer samples with permission.
2. **Conversion service:** .NET 8 worker, runner, queue, storage, derivative
   validation, audit, metrics.
3. **API and UI:** upload, status, retry, asset card, PDF viewer integration,
   original download.
4. **Gates:** O1–O5, hostile files, load test, failure recovery.
5. **Flagged internal rollout**, then a release decision. No production claim
   before the gates pass.

## Decisions made

- Server-side commercial conversion; no client-side Office parser.
- Maximum fidelity over open-source conversion; licensed fonts are in scope.
- The converted PDF is the review artifact; the original Office file is
  authoritative and downloadable.
- Comments use the existing PDF anchor on the derivative; no new Office anchor
  kind.
- The initial converter is a .NET 8 service; the interface permits a Java or
  other vendor implementation.
- Derivatives and assets are immutable; no silent reconversion or re-anchoring.
- The runner leases jobs and handles decrypt/encrypt/storage outside the
  sandbox. The sandbox has no network, DB, or object-store credentials.
- Office upload is 25 MiB, the derivative is capped at 50 MiB, and direct PDF
  uploads keep the 15 MiB cap. The PDF threat model is extended for derivative
  rows.
- Phase 1 is asset-card-only; no new Lexical/canonical Office node.
- Exactly one current `review_pdf` derivative per Office asset. A ready
  derivative is not replaced in Phase 1; a repair/upgrade means a new Office
  asset. Retrying a failed job resets the same job row.
- Derivatives are hidden from the normal asset list and protected from direct
  deletion; deleting the Office asset removes the pair explicitly.
- `display_name` is a general asset field, populated from the upload filename.
- Quotas are per deployment and per document, not per tenant.
- Archive export/import includes the original, the ready derivative, metadata,
  and IDs; a missing derivative is re-created on import.
- Preflight and conversion are both sandboxed; output is sanitized as a PDF.
- On-prem deployment is assumed; no managed conversion service.
- No production enablement before O1–O5.

## Open questions

- Vendor and budget after the bake-off (Aspose, Apryse, or Syncfusion).
- Font licensing scope: which fonts and which customer contracts.
- Whether to extract Office-native comments into a read-only list in Phase 1.
