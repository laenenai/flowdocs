# PDF/WASM threat model and data classification

- **Status:** Draft for security review. This document is the review authority
  for every PDF workstream; a change that weakens a control here needs security
  review before merge.
- **Date:** 2026-12-09
- **Scope:** the FlowDoc `pdf` block, the shared PDFium-WASM render worker, the
  PDF asset upload/metadata path, PDF annotations and comments, the thumbnail
  cache, and the build/release pipeline that produces the engine.
- **Not in scope:** server-side PDF rendering (an explicit anti-goal), PDF
  export, text extraction into FlowDoc content, OCR, forms, signatures, printing,
  and the native browser PDF plugin. Any of those is a new design with its own
  review.
- **Companion documents:**
  - `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md` — product
    design and the production security gate.
  - `docs/superpowers/plans/2026-12-09-pdf-security-gate.md` — headers, CI, and
    serving work (Plan 1d).
  - `docs/superpowers/plans/2026-12-09-pdfium-wasm-spike.md` — pinned engine,
    corpus, and facade.
  - `docs/SECURITY.md` — existing platform controls this model builds on. The
    PDF section there lists the release gate.
  - `docs/adr/0007-comments-marks-and-backend-bodies.md`,
    `docs/adr/0008-live-comments-sse.md`,
    `docs/adr/0013-envelope-encryption.md`,
    `docs/adr/0017-flowdoc-import-export.md`.

## 0. How to read the controls

Each control is labelled with one of:

- **Existing** — present in this revision and named by file.
- **Gate** — required by one of the PDF plans; it does not exist yet and the
  release is blocked until its verification passes.
- **Default** — a numeric limit or policy value this document sets because the
  design names the control but not the number. Defaults may be tightened at any
  time; loosening one is a security-review change.

Two standing rules:

1. **No PDF parsing is enabled until the gate is green.** `PDF_FEATURE_ENABLED`
   stays `false` and the block renders its file-icon fallback until every row in
   `docs/SECURITY.md` §8 has passing evidence.
2. **Events, logs, metrics, and audit carry identifiers only.** Never PDF text,
   annotation geometry, comment bodies, filenames, page images, tokens, keys, or
   search queries. A field that is not on the audit allowlist is dropped, not
   truncated.

## 1. System and trust boundaries

```text
 Internet / hostile uploader
        │  TLS, JWT or BFF session
        ▼
 ┌──────────────────────────────┐
 │ Ingress + Go BFF / Node API  │  authn, authz, caps, audit, headers
 └───────┬──────────────┬───────┘
         │              │
         │              ├── Postgres (comments, annotations, metadata)
         │              ├── OpenBao Transit + S3 (asset ciphertext)
         │              ├── SSE comment/annotation events (IDs only)
         │              └── Hocuspocus document sync (Yjs state)
         ▼
 Browser app origin (SPA)
   ├─ main thread: PdfNode, viewer shell, text layer, annotation layer
   ├─ postMessage ──► dedicated PDF worker (PDFium-WASM + Rust facade)
   │                    no DOM, no network, no storage use, 400 MB ceiling
   └─ IndexedDB: encrypted thumbnail cache (per-device WebCrypto key)
```

| Boundary | What crosses it | Why it matters |
| --- | --- | --- |
| **B1** Internet → ingress | Untrusted PDF bytes, filenames, annotations, comment bodies | Everything from here is hostile until validated. |
| **B2** Browser → Node API/BFF | Bearer JWT or `HttpOnly` session cookie; asset reads/writes | The viewer is not an authorization boundary; every mutation is re-authorized server-side. |
| **B3** Main thread → worker | `ArrayBuffer` PDF bytes and structured `postMessage` commands/results | The worker is the only component allowed to parse hostile bytes; messages are still validated and size-capped. |
| **B4** Worker → browser network/storage | Must be nothing | One stray `fetch`, `WebSocket`, `EventSource`, `importScripts`, or IndexedDB call turns a parser bug into an exfiltration path. |
| **B5** Node API → Postgres/OpenBao/S3 | Ciphertext, wrapped DEKs, plaintext comments/annotations | Existing envelope encryption and database access controls apply unchanged. |
| **B6** Server → browser HTTP cache | PDF and thumbnail bytes | A cached plaintext PDF or thumbnail survives logout and leaks across users on a shared device. |
| **B7** Build → shipped engine | PDFium revision, WASM binary, Rust dependencies, fonts | A compromised build or dependency is indistinguishable from a parser backdoor. |
| **B8** Comments/annotations → SSE → other clients | IDs and mutation kinds | A body or geometry in an event leaks content to every subscriber and into proxy logs. |

### Attacker capabilities assumed

- An authenticated user with `write` can upload an arbitrary file up to the
  asset cap, including a crafted PDF, a polyglot, or a truncated file.
- An authenticated user with `comment` can create/update/delete marks and
  comments, including hostile text, geometry, and quotes.
- PDF text, annotation labels, quotes, titles, and filenames can contain HTML,
  script, bidi controls, and very long strings.
- A dependency, font, or downloaded engine artifact can be compromised upstream.
- An attacker cannot read another tenant's document without a token/ACL bug; the
  existing JWT scope and capability checks in `packages/server/src/auth.ts`,
  `packages/server/src/auth-jwt.ts`, and the `requireDocumentAccess` function in
  `packages/server/src/auth.ts` are assumed correct and are tested separately
  (`packages/server/src/api-auth-http.test.ts`).

### Out of scope / accepted residual risk

- A compromised browser, OS, extension, or the user's own session can read what
  that user can read. Client-side malware after decryption is outside the
  platform boundary (`docs/SECURITY.md`).
- A PDFium memory-safety bug that escapes the WebAssembly/browser sandbox is a
  browser-vendor vulnerability. The worker, CSP, and 400 MB ceiling limit blast
  radius; the browser process sandbox is the last line. Keep PDFium pinned and
  patch deliberately.
- Comment bodies and annotation rows are plaintext in Postgres, matching the
  existing comments posture in ADR 0007. Database/backup encryption and ACLs are
  the control; encrypting them is a separate slice.
- The thumbnail cache is local-at-rest hygiene under a per-device key, not the
  asset's end-to-end guarantee. A compromised browser profile can read the
  cache while the key is present.
- Audit records are append-only rows, not a hash-chained, externally anchored
  proof. That limitation is shared with `flowdoc_transfers` (ADR 0017).
- DoS against the user's own tab is contained by worker termination, not
  prevented; the server-side caps below protect the service.

## 2. Assets

| ID | Asset | Why it matters | Classification |
| --- | --- | --- | --- |
| A1 | PDF plaintext bytes | Customer document content; the reason the feature exists | Restricted |
| A2 | PDF-derived text, quotes, search index | Verbatim content in another form | Restricted |
| A3 | Page thumbnails and tiles | A rendering of the document | Restricted |
| A4 | Annotation geometry, labels, style | Reveals what was marked and where; can encode text via quotes | Confidential |
| A5 | Comment bodies, authors, threads | User-generated content and identity | Confidential |
| A6 | Asset DEKs, wrapped DEKs, OpenBao token, JWTs | Decrypts A1/A3 or authorizes access | Secret |
| A7 | WASM binary, PDFium build, font packs | Integrity of the parser and renderer | Integrity-critical |
| A8 | Tenant/document isolation and service availability | A cross-document read or a service-wide OOM is a platform incident | Integrity/availability |
| A9 | Audit and operational records | Evidence of who did what | Internal |

## 3. Threat catalogue

Each entry states its asset, threat, control, and verification. IDs are stable
so later plans and tests can cite them.

### TH-01 Malicious PDF objects

**Asset:** A1, A7, A8.

**Threat:** A crafted object graph — bad xref, cyclic references, type confusion,
deeply nested dictionaries, invalid stream lengths — triggers a PDFium
memory-safety or logic bug, hangs the parser, or corrupts the worker's
bookkeeping.

**Control:** PDFium is reached only through the coarse buffer-in/buffer-out Rust
facade in `packages/pdfium-wasm` (planned, M0); no `unwrap()` on untrusted bytes;
every failure becomes a typed `PdfError` (`OpenFailed`, `RenderFailed`,
`TextFailed`, `LimitExceeded`, `EncryptedUnsupported`). Parsing runs in the
dedicated worker, never on the main thread. The worker is terminated and replaced
on panic, OOM, or a missed deadline; state is never reused. The engine revision is
pinned (TH-15) and updated deliberately with a corpus re-run.

**Verification:** `packages/pdfium-wasm/tests/open.test.mjs`,
`render.test.mjs`, and `text.test.mjs` (planned, M0); the malformed/truncated
corpus in `scripts/pdf-corpus` (qpdf and hex edits; planned, M0) returns typed
errors, never a crash or an unhandled rejection; a forced panic in a test
produces a fresh worker and a visible error card; `cargo test` and
`wasm-pack build` are green once that package lands.

### TH-02 Embedded JavaScript, Launch, and URI actions

**Asset:** A1, A8, the user's other tabs and network position.

**Threat:** A PDF carries `/OpenAction`, `/AA`, `/JavaScript`, `/Launch`,
`/URI`, `/SubmitForm`, `/GoToR`, or `/GoToE` and the viewer executes it, opens a
URL, launches a handler, or submits data.

**Control:** PDFium is built or selected with JavaScript/V8 disabled
(`PDF_ENABLE_V8=OFF`); if a prebuilt package is used, its build configuration is
recorded and verified, not assumed. The facade exposes no action, JavaScript,
launch, or navigation API. Link annotations render as inert text/graphics: the
viewer never creates an `<a href>` from PDF data and never calls `window.open`
or `location.assign`. The main-document CSP has no inline script and
`default-src 'none'`; the worker has no network (TH-10). Build flags are asserted
before the binary is accepted.

**Verification:** security fixtures with `/OpenAction << /S /JavaScript ... >>`,
`/AA`, `/Launch`, `/URI (https://example.invalid/)`, and `/SubmitForm`; the
Playwright test asserts no navigation, no request to the URI host, no dialog, and
no console script execution; `scripts/pdfium/fetch-pdfium.mjs` and
`docs/decisions/2026-12-09-pdfium-wasm-build.md` (both planned, M0) record and
assert `PDF_ENABLE_V8=OFF`.

### TH-03 Embedded files and portfolios

**Asset:** A1, A8, the server's object store.

**Threat:** A PDF embeds another file (attachment, portfolio, `/EmbeddedFile`) and
the viewer lists, extracts, executes, or re-uploads it, turning the viewer into a
file-distribution or malware path.

**Control:** The facade exposes no attachment enumeration or extraction. The
viewer has no attachment list, download control, or blob URL for embedded files.
Upload accepts one PDF body and stores it as one asset; it never recurses into
portfolios. Export returns the original PDF bytes only.

**Verification:** an `attachment.pdf` fixture with an embedded executable and a
portfolio asserts no attachment name reaches the DOM, no network request, no blob
URL, and no second asset row; the archive round-trip contains only the original
PDF.

### TH-04 XFA forms

**Asset:** A1, A8.

**Threat:** An XFA form carries scripts, external data connections, or a
dynamic layout engine that executes or fetches; it may also render differently
from the static page and mislead a reviewer.

**Control:** PDFium is built or selected with `PDF_ENABLE_XFA=OFF`; dynamic XFA
is rejected with `PdfError { code: "UnsupportedXfa" }` when no static page can be
rendered.
AcroForm fields, if present, are rendered as their static appearance only: no
input widgets, no submit, no calculation, no script. The viewer never claims a
form is fillable.

**Verification:** an XFA-only fixture and an XFA+AcroForm fixture; build-config
assertion for `PDF_ENABLE_XFA=OFF`; test asserts no `<input>`, `<form>`, or
network request is created and the error is typed.

### TH-05 Embedded fonts and CMaps

**Asset:** A1, A2, A7, A8.

**Threat:** A malformed embedded font program or CMap exploits the font parser,
a font bomb consumes memory, a missing CMap silently maps glyphs to wrong
Unicode (corrupting copy/search), or the viewer fetches a font from the network
and leaks the document context.

**Control:** Fonts are parsed only inside the worker, under the decoded-stream
and memory caps (TH-06/TH-07). No remote `@font-face`, no CSS `url()` to a
third-party host, and no worker network. If language packs are bundled (the
CJK font-payload decision is still open), they are served same-origin with
pinned SHA-256 and their license recorded in `THIRD_PARTY_NOTICES.md`;
`scripts/security-license-allowlist.json` must then include the font license
(Noto is OFL-1.1, which is not currently listed). If the viewer relies on
system fonts instead, ship no font payload and record that decision. Extracted
text is sanitized for DOM insertion at the text-layer boundary: strip NUL,
C0 controls other than tab/newline, and lone surrogates; do not change readable
characters.

**Verification:** CJK, Arabic, and Hebrew fixtures in the corpus produce the
expected text order; a malformed CMap/font fixture returns a typed error without
crashing; a document opened with the network blocked renders with the bundled
pack (or the documented system-font fallback); the license/SBOM job reports the
font license and notice if a pack ships.

### TH-06 Decompression and object bombs

**Asset:** A8 (service and browser availability).

**Threat:** A small file inflates to gigabytes through `/FlateDecode`,
object streams, or repeated filters; a document declares millions of objects or
deep nesting; the parser or the tab runs out of memory.

**Control:** Enforce the limits in §4 before or during open: 15 MiB file, 500
pages, 64 MiB decoded per stream, 256 MiB decoded per document, 200,000 objects,
nesting depth 64, and a 400 MB worker ceiling. The main thread also enforces
wall-clock deadlines and calls `worker.terminate()` on breach. Server-side
metadata parsing (`pdf-lib`, `processPdf` in `packages/server/src/assets.ts`)
runs under the 15 MiB and 500-page caps and a cooperative parse deadline
(`PDF_PARSE_BUDGET_MS`, §4); the deadline is checked between parse steps and
**cannot preempt pdf-lib's synchronous parse**, so a crafted ≤15 MiB PDF can
block the Node event loop for the parse duration. That residual risk is
recorded in §8 and closed by the **Server parse isolation** gate row (§7,
item 9): worker-thread isolation with a hard deadline before PDF is enabled
in production. Upload transport accepts at most the largest legal asset —
the route uses
`express.raw({type: '*/*', limit: Math.max(env.ASSET_MAX_BYTES, PDF_MAX_BYTES)})`
in `packages/server/src/api.ts` — and each pipeline enforces its own typed
cap after the byte sniff: `ASSET_MAX_BYTES` for images, `PDF_MAX_BYTES` for
PDFs. A PDF that cannot be parsed (bad xref, truncated body, encrypted with a
secret the server lacks) fails the upload with the typed `415` and is never
stored; `width`/`height` come from page 1 of a successfully parsed document,
and 612×792 is used only when page 1 parses but its box data is unreadable or
degenerate.

**Verification:** a stream-bomb fixture (small file, huge decoded stream) and an
object-bomb fixture assert `PdfError { code: "LimitExceeded" }`, worker
replacement, and a visible error; the upload metadata parser test asserts the
parse deadline, the typed `415` rejection of malformed bytes with no stored
asset, and the 612×792 fallback only for an unreadable/degenerate page-1 box;
the service health endpoint stays green during the test.

### TH-07 Huge pages

**Asset:** A8, A3.

**Threat:** A page declares a 200-inch MediaBox, an enormous CropBox, or a tiny
`UserUnit` that turns a normal page into a giant pixel surface, exhausting memory
or hanging layout.

**Control:** Reject a page whose MediaBox/CropBox side exceeds 14,400 pt (200 in)
or whose area exceeds 25,000,000 pt²; clamp zoom so a rendered tile never exceeds
4096×4096 device pixels; render 512 CSS px tiles and a ~1200 px thumbnail long
edge; cap the tile cache at 128 MB desktop / 64 MB iPad. A rejected page shows a
page error card while the rest of the document remains usable; a document that
cannot open shows the file-icon fallback.

**Verification:** fixtures at 14,400 pt and above the area cap; assert the
render path allocates within the budget, the tile size clamp holds, memory stays
under 400 MB, and the error is per-page rather than a whole-viewer crash.

### TH-08 Malformed and truncated files

**Asset:** A1, A8.

**Threat:** Truncated files, missing EOF, invalid xref, wrong version, or random
bytes crash the worker, hang the tab, or produce a partial render that is
mistaken for the document.

**Control:** Upload sniffs the `%PDF-` magic at offset 0 and never trusts
`Content-Type`. Trailer/EOF and version sanity are not checked separately: the
server relies on `PDFDocument.load`, which also rejects an encrypted file, and
surfaces any load failure as the typed `415`. The upload path branches before
`processImage`, so `sharp` never inspects PDF bytes; the non-rendering metadata
parser is bounded by page and time limits. A PDF that fails to parse — malformed,
truncated, or encrypted with a secret the server lacks — fails the upload with
the typed `415` (`MalformedPdfError` → `Unsupported or malformed PDF`) and is
never stored. For a successfully parsed document, `width`/`height` come from
page 1; 612×792 is used only when the page-1 box data is unreadable or
degenerate. The worker converts every load failure to `OpenFailed`; a partial
page render is discarded, never shown. Encrypted/password PDFs are rejected in
v1 — there is no password entry or storage; the planned worker-side
`EncryptedUnsupported` error names the same refusal on the client.

**Verification:** fixtures truncated at several offsets, a missing-EOF file, a
bad-xref file, a `%PDF-` polyglot, and an encrypted file (planned); upload tests
assert the magic sniff and the typed `415` with no stored asset for the
unparseable fixtures, and the 612×792 fallback only for a parsed document with
an unreadable/degenerate page-1 box; worker tests assert typed errors and no hang
under the open deadline; the E2E asserts the document still opens with a file
icon.

### TH-09 WASM module tampering

**Asset:** A7, A1.

**Threat:** An attacker replaces the `.wasm` or JS glue on disk, in a cache, or
in transit with a malicious module, obtaining PDF plaintext or a network-capable
parser.

**Control:** The engine is served same-origin from immutable, content-hashed
files with no CDN and no `unsafe-eval` (only `wasm-unsafe-eval`). The build emits
a SHA-256 manifest. The main thread fetches the engine bytes once (or the build
inlines them), verifies the hash, and transfers the bytes to the worker; the
worker re-verifies before `WebAssembly.instantiate` and has no fetch path of its
own (TH-10). The same manifest is checked in CI, and the pinned PDFium revision
and artifact SHA-256 are recorded by `scripts/pdfium/fetch-pdfium.mjs` and
`docs/decisions/2026-12-09-pdfium-wasm-build.md` (both planned, M0). The worker
response CSP allows only `script-src 'self' 'wasm-unsafe-eval'` and no
`connect-src`.

**Verification:** a tamper test flips one byte in the served `.wasm` and asserts
the worker refuses with an engine-integrity error and the viewer stays on the
file icon; CI verifies the manifest against the built artifact; the SBOM lists
the engine and hash.

### TH-10 Worker escape and network access

**Asset:** A1, A6, A8, the user's session.

**Threat:** A parser bug or malicious postMessage escapes the intended
buffer-in/buffer-out surface, reads cookies/IndexedDB, or uses `fetch`,
`WebSocket`, `EventSource`, or `importScripts` to exfiltrate bytes.

**Control:** One dedicated module worker per open viewer; the worker has no DOM,
no `document.cookie`, and is served with
`Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'`.
Because `connect-src 'none'` also blocks the worker's own engine download, the
main thread fetches the WASM (or the build inlines it) and transfers the bytes
after a hash check; the worker never fetches. The worker entry is a same-origin
module URL whose response carries that CSP, not a blob URL: a blob worker
inherits the document policy, whose `connect-src` must allow the API/SSE origins,
and would lose the no-network guarantee. `worker-src 'self' blob:` exists only as
a bundler/dev fallback; the production build and the gate assert a same-origin
worker URL, and no PDF-derived string ever becomes a worker URL. The facade exposes only typed commands; postMessage
inputs and outputs are schema-validated and size-capped, and transferred buffers
are detached. The worker code never uses `fetch`, `XMLHttpRequest`, `WebSocket`,
`EventSource`, `importScripts`, `indexedDB`, or `caches`; this is enforced by a
bundle check and a test harness that makes those globals throw. The worker is
terminated on close and on every breach; no pool is shared across documents
(TH-14). COOP/COEP stay off until a renderer proves threads are needed and Safari
is validated (plan ruling R2).

**Verification:** a Playwright network trace during open, render, text, and
annotation use shows only same-origin static engine/font requests; the worker
unit test asserts the forbidden globals are never called; a response-header test
asserts `connect-src 'none'` on the worker module; a static bundle scan fails CI
on the forbidden identifiers.

### TH-11 Text-layer XSS

**Asset:** A1, A2, A5, the user's session.

**Threat:** PDF text, an annotation quote/label, a title, or a filename contains
`<img onerror=...>`, `</span><script>`, a `javascript:` URL, or bidi/control
characters, and the viewer inserts it as HTML or a link.

**Control:** The text layer and annotation labels are built with
`textContent` / `createTextNode` only; no `innerHTML`, `insertAdjacentHTML`, or
template interpolation of PDF data. No anchor is created from PDF data. Quotes,
titles, and labels are length-capped and sanitized for control characters, then
rendered as text. The document CSP is `default-src 'none'; script-src 'self'
'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; form-action 'self'`, so
inline script and injected objects do not execute even if a sink is missed.
`object-src 'none'` also blocks a plugin/PDF embed path.

**Verification:** hostile-text fixtures (HTML tags, event handlers, `javascript:`,
`data:`, bidi overrides, 1 MB of text) assert the DOM contains only text nodes, no
`script`/`img`/`iframe`/`object` is created, copy output matches the source text,
and no navigation occurs; an annotation label/quote fixture does the same; the
E2E asserts an inline script injected into a test page is blocked by CSP.

### TH-12 Annotation geometry abuse

**Asset:** A4, A5, A8.

**Threat:** A commenter submits `NaN`/`Infinity`, negative or enormous
coordinates, a page outside the document, a 10-million-point ink stroke, a
64 MB geometry blob, a cross-document `assetId`, a spoofed author, or HTML in a
style/label; rendering the mark exhausts memory or the mark is attached to
another document.

**Control:** All annotation writes go through the server (`pdf_annotations`,
Plan 3), never straight to a client store. The server verifies document access,
that `assetId` belongs to the document and is `application/pdf`, and that
`0 <= page < page_count` (0-based). Geometry must be finite and within the page
box expanded by 72 pt; rectangles have positive width/height; ink pressure is in
`[0,1]`; caps are 10,000 points, 1,000 quads, 64 KiB geometry JSON, and 8 KiB
style JSON. Quote and body
reuse the existing budgets in `packages/server/src/input-budgets.ts`: quote
2,000 code units / 8 KiB, body 5,000 code units / 20 KiB. The author always comes
from verified claims, never the body. Create/update/delete require the `comment`
capability; `read` lists. SSE events carry IDs and mutation kinds only.

**Verification:** server tests reject each malformed shape with `400`, a
cross-document asset with `404`, a viewer write with `403`; a boundary fixture
places a mark at the page edge and after zoom/rotation and asserts it does not
drift; the geometry fuzzer (random finite/NaN/Infinity/negative values) never
produces a 5xx; the SSE test asserts no body/geometry in the event.

### TH-13 Cache leakage

**Asset:** A1, A3, A6.

**Threat:** A decrypted PDF, thumbnail, or tile is written to the HTTP cache,
CacheStorage, a service worker, or an unencrypted IndexedDB entry and survives
logout, user switch, or asset deletion on a shared device.

**Control:** PDF asset responses use
`Content-Disposition: attachment`, `Cache-Control: no-store`, and
`X-Content-Type-Options: nosniff` through
`packages/server/src/pdf-serving.ts` (planned, Plan 1d); no presigned URLs. The
thumbnail cache is encrypted AES-GCM with a per-device, non-extractable WebCrypto
key, keyed by asset id + page + target size + renderer version; the plaintext
never enters CacheStorage or a service worker. The cache is cleared on logout
(`POST /bff/logout` handling), asset deletion, renderer version bump, and a kill
switch; tile/page caches are memory-only and dropped on viewer close; blob URLs
are revoked on unmount.

**Verification:** `packages/server/src/pdf-serving.test.ts` (planned, Plan 1d)
asserts the three headers for `application/pdf` and leaves image caching
unchanged; an E2E inspects IndexedDB
after rendering and finds no `%PDF-`, no plaintext text, and no page image — only
ciphertext, nonce, and version; logout and asset deletion clear the cache
database; the HTTP cache for an asset fetch is empty.

### TH-14 Cross-document worker state

**Asset:** A1, A8.

**Threat:** A shared worker, module-level global, or cache keeps page or text
state from document A when document B opens, leaking content or corrupting
rendering.

**Control:** One worker per open viewer; `terminate()` on close, navigation, and
error. If a shared thumbnail worker is introduced, it may hold one document at a
time and must close every page/handle before opening the next. The Rust facade
has no module-level document global and no cache keyed by anything but the
explicit handle. Thumbnail cache keys include `assetId` and the renderer version.
A worker that panics or OOMs is discarded, never restarted in place.

**Verification:** a test opens A, closes it, opens B, and asserts no A text, page,
or thumbnail is present; two viewers open concurrently get two workers; a forced
panic leaves no reusable worker; the 30-minute session heap check in the spec
shows no monotonic growth.

### TH-15 Supply-chain compromise

**Asset:** A7, A1, the release pipeline.

**Threat:** A compromised PDFium revision, Rust crate, npm dependency, font, or
build tool ships a backdoor; a license or provenance gap ships material the
project cannot distribute.

**Control:** PDFium is fetched from a pinned revision with a verified SHA-256 by
`scripts/pdfium/fetch-pdfium.mjs`, recorded in
`docs/decisions/2026-12-09-pdfium-wasm-build.md` and
`packages/pdfium-wasm/vendor/pdfium/README.md` (all three planned, M0); no
floating download. The Rust workspace (planned, M0) commits `Cargo.lock`;
`cargo audit` and `cargo deny check` against `deny.toml` (planned, Plan 1d) run
when the Rust project exists. `npm run security:check` (planned, Plan 1d) runs
`npm audit --audit-level=high` plus the existing
`scripts/tree-security-release-checks.mjs` manifest/license checks against
`scripts/security-license-allowlist.json` and
`scripts/security-release-manifest.json`. `npm run security:sbom` (planned,
Plan 1d) writes `reports/sbom.cdx.json` (planned, Plan 1d) via `scripts/sbom.mjs`
(planned, Plan 1d). BSD-3-Clause is already allowed; if a Noto pack ships
(OFL-1.1), that license must be added with a notice, not silently. PDFium and any
shipped font notices go in `THIRD_PARTY_NOTICES.md`.

**Verification:** `npm run security:check` and `npm run security:sbom` (planned,
Plan 1d), `cargo audit`, and `cargo deny check` are green in the CI `security`
job (planned, Plan 1d); the `pdfium-wasm` job (planned, M0) stays separate so a
Rust failure is attributable; changing the pinned SHA fails the fetch; the SBOM
contains PDFium, its transitive native libraries, fonts, and the WASM hash; the
license allowlist reports every font and engine license without an unexplained
exception.

## 4. Limits and policy values

These are the v1 release-gate values. A lower value is always allowed; a higher
value needs security review and an updated corpus run.

| Limit | v1 value | Enforcement point | Status |
| --- | --- | --- | --- |
| PDF file | 15 MiB (15,728,640 bytes) | `ASSET_MAX_BYTES` in `packages/server/src/env.ts`; `express.raw` limit in `api.ts` | Existing ceiling; default is 10 MiB |
| Pages | 500 | server metadata parse and worker `page_count` check | Gate (Plan 2) |
| Server metadata parse | 10 s cooperative deadline (`PDF_PARSE_BUDGET_MS`) | `processPdf` in `packages/server/src/assets.ts` | Existing; cooperative — cannot preempt the synchronous parse; release blocker, §8 |
| Page side | 14,400 pt (200 in) | worker page-info check | Default |
| Page area | 25,000,000 pt² | worker page-info check | Default |
| Decoded stream | 64 MiB per stream | worker/facade stream budget | Default |
| Decoded document | 256 MiB total | worker/facade stream budget | Default |
| Objects | 200,000 per document | worker/facade object budget | Default |
| Object nesting | 64 | worker/facade depth budget | Default |
| Open deadline | 5 s | main-thread watchdog, then `terminate()` | Default |
| Per-page operation | 2 s | main-thread watchdog | Default |
| Full text index | 30 s, cancellable | main-thread deadline | Default |
| Worker memory | 400 MB desktop, 200 MB iPad (fast follow) | worker heap + watchdog | Default |
| Tile | 512 CSS px, max 4096×4096 device px | tile scheduler | Default |
| Tile cache | 128 MB desktop, 64 MB iPad | LRU | Default |
| Text chars | 1,000,000/page, 10,000,000/document | text layer/find index | Default |
| Annotation geometry | 64 KiB JSON, 10,000 points, 1,000 quads | server validator | Default |
| Annotation style | 8 KiB JSON | server validator | Default |
| Annotation page | 0 ≤ page < `page_count` | server validator | Gate (Plan 3) |
| Comment body | 5,000 code units / 20 KiB | `packages/server/src/input-budgets.ts` | Existing |
| Comment quote | 2,000 code units / 8 KiB | `packages/server/src/input-budgets.ts` | Existing |
| Thumbnail | ~1200 px long edge, encrypted local cache | thumbnail path | Gate (Plan 2) |
| Metric labels | bounded enumerations only; no IDs | `packages/server/src/metrics.ts` | Existing rule |

The 15 MiB envelope needs `ASSET_MAX_BYTES=15728640` in a deployment that
accepts the largest documents. The current default (10 MiB) is smaller and
therefore compliant; the startup guard already refuses anything above 15 MiB.

## 5. Active-content policy

Any row marked **deny** must never execute, fetch, navigate, or create a DOM
control from PDF data.

| PDF feature | Policy | Enforcement |
| --- | --- | --- |
| JavaScript (`/JS`, `/JavaScript`, `/OpenAction`, `/AA`) | **Deny** | `PDF_ENABLE_V8=OFF`; no JS/action API in the facade |
| Launch (`/Launch`) | **Deny** | no action dispatch; no process/URL bridge |
| URI (`/URI`), `GoToR`, `GoToE` | **Deny** navigation | links inert; no `<a>`; worker network off |
| SubmitForm / ImportData | **Deny** | no form submission, no network |
| Embedded files, attachments, portfolios | **Deny** | no attachment API, no list/download, no recursion |
| XFA | **Deny** dynamic | `PDF_ENABLE_XFA=OFF`; static or typed error |
| AcroForm widgets | **Static appearance only** | render-only; no inputs, no calculations |
| Digital signatures | **Appearance only** | no OCSP/CRL fetch; no validity claim |
| External streams / remote images | **Deny** | no network; no external stream handler |
| 3D, movie, sound, multimedia | **Deny** | no playback API; placeholder |
| Optional content groups | **Allow rendering** | no script, no external data |
| Embedded fonts/CMaps | **Allow parsing, capped** | stream/memory caps; no remote fonts |
| Encrypted/password PDFs | **Reject in v1** | upload: `PDFDocument.load` failure → typed `415`, never stored; worker: `EncryptedUnsupported` |
| Hyperlinks in the text layer | **Plain text only** | `textContent`; no anchors |

## 6. Data classification and handling

Classification scale:

- **Restricted** — customer document content. Need-to-know via the document ACL;
  never in logs, metrics, audit, or error messages.
- **Confidential** — derived or user-authored content that can reveal document
  content or identity. ACL-gated; never in logs/metrics; audit only by ID.
- **Internal** — operational metadata with no content. Ops-readable; bounded
  cardinality.
- **Secret** — key material or bearer credentials; readable only inside the
  crypto/auth boundary and never logged.
- **Integrity-critical** — a shipped artifact whose substitution would
  compromise every document (engine, fonts, build outputs).
- **Availability** — service continuity rather than content; an outage is the
  impact.

| Data | Examples | Class | At rest | Retention and deletion | Audit |
| --- | --- | --- | --- | --- | --- |
| **PDF bytes** | Original file, decrypted bytes in worker | Restricted | Ciphertext in S3 (`documents/<documentId>/assets/<assetId>/<variant>`) under a per-asset 256-bit DEK; wrapped DEK in `document_assets`; AES-256-GCM `app-aes-gcm-v1`, AAD binds asset/document/MIME/size/variant (`docs/SECURITY.md` §5) | Life of the asset/document. Delete is crypto-shred first: soft-delete row, null wrapped DEK, then best-effort delete ciphertext. Document delete cascades. Backups may retain unreadable ciphertext until they expire | Upload/view/download: actor, document, asset, result, request id — 365 days |
| **Thumbnails / tiles** | Page-1 thumbnail, viewer tiles | Restricted | Thumbnails: IndexedDB ciphertext under a per-device, non-extractable AES-GCM key. Tiles: memory only. No server thumbnail in v1 | Until logout, asset deletion, renderer version bump, kill switch, or browser eviction. No server copy, no backup | None server-side; local deletion is not remotely auditable |
| **Extracted text** | Text-layer spans, copy buffer, find index, quotes | Restricted | Memory only in the worker/viewer; never persisted, never sent to the server, not indexed by FlowDoc search | Viewer close or worker termination. Copy buffer is OS-owned once the user copies | None; no server event |
| **Annotations** | Page, geometry, kind, style, quote, author, timestamps | Confidential; the `quote` field is Restricted-derived | Plaintext `pdf_annotations` (Plan 3) and `comment_threads.pdf_annotation_id`; same posture as comments | Life of the document/asset; `asset_id` cascade deletes marks; archive export includes `annotations.json` | Create/update/delete: actor, document, asset, annotation, result, request id — 365 days |
| **Comment bodies** | Thread body, replies, author name/color, resolved | Confidential | Plaintext `comment_threads.body` and `comment_replies.body` in Postgres; not encrypted by the document DEK (ADR 0007) | Life of the document; comment delete and document cascade; archive export includes `comments.json` | Existing comments API; no body in logs. PDF events carry IDs only |
| **Render metrics** | Parse failures, worker crashes, OOM, CSP violations, durations | Internal | Prometheus registry (`packages/server/src/metrics.ts`), bounded labels, no IDs or content | 90 days in the metrics backend (platform default); aggregated, no per-user history | Ops only; `/metrics` is private-network only |
| **Operational logs** | Route, status class, latency bucket, error code | Internal | Structured JSON via `packages/server/src/observability.ts`; strict field allowlist | 30 days (platform default) | Ops only; no content |
| **Audit records** | PDF actions and worker failures | Internal (identifiers) | Append-only audit record; the platform precedent is `flowdoc_transfers` (ADR 0017) | 365 days | Ops/security; exported only on incident review |
| **Keys/tokens** | DEKs, wrapped DEKs, OpenBao token, JWT | Secret | OpenBao Transit / `ENCRYPTION_DEV_KEY` local; never logged or persisted raw | Per key rotation; DEK cache 60 s and zeroed on eviction | Key events only; no key material |

### Data rules

1. **Never emit** PDF text, page images, annotation geometry, comment bodies,
   filenames, PDF metadata (author/title/subject), search queries, or decrypted
   bytes into logs, metrics, audit, error messages, or crash reports. A filename
   or title is allowed only as document content, never as telemetry.
2. **Encryption at rest** for PDF bytes reuses the existing asset envelope; no
   new key hierarchy. Thumbnail encryption is local hygiene, not an end-to-end
   guarantee, and the UI/docs must not claim otherwise.
3. **Comments and annotations are plaintext metadata** in Postgres, as comments
   are today. The compensating controls are the document ACL, database access,
   backups, and the identifier-only audit trail. Encrypting them is a separate
   slice.
4. **Retention defaults** follow the platform: logs 30 days, metrics 90 days,
   audit 365 days (ADR 0017 uses 365-day audit retention), content for the life
   of the document. Backups follow the platform backup schedule; crypto-shredding
   makes deleted PDF ciphertext unreadable once the DEK is gone.
5. **Deletion** of a PDF asset removes the annotation rows by cascade, purges the
   local thumbnail entry, and leaves comment threads readable with a deleted
   asset state (matching the existing image behavior).
6. **Archive export** carries the original PDF bytes, `annotations.json`, and
   `comments.json` under the existing archive rules. The archive is the user's
   copy; it is not a new retention store.
7. **Access** is the existing capability model: `read` to view/download and list
   marks; `comment` to create/update/delete marks and comments. The viewer never
   enforces authorization on its own.

### Audit event contract

One record per attempt, success or failure:

```json
{
  "event": "<enum: pdf.upload | pdf.view | pdf.download | pdf.annotation.create | pdf.annotation.update | pdf.annotation.delete | pdf.worker.failure | pdf.killswitch>",
  "actorId": "<verified sub>",
  "documentId": "<id>",
  "assetId": "<id, when applicable>",
  "annotationId": "<id, when applicable>",
  "result": "success | denied | error | limit",
  "requestId": "<server request id>",
  "at": "<ISO-8601>"
}
```

Rules: no PDF text, geometry, quote, body, filename, title, or key; `event`,
`result`, and error codes are enumerations; the record is written only after the
authorization check; a failed write must not fail the user action (audit is
best-effort, with a counter). The existing `flowdoc_transfers` table is the
platform precedent for an append-only audit record, not a table to reuse for PDF.

## 7. Verification and release gate

The gate is met only when every item below has passing evidence linked from the
release PR. The same list is summarized in `docs/SECURITY.md` §8.

**Status legend:** this is a target-state checklist, not a claim that every
control is shipped. `(planned, Plan 1d)` marks artifacts delivered by
`docs/superpowers/plans/2026-12-09-pdf-security-gate.md`; `(planned, M0)` marks
artifacts delivered by the PDFium-WASM spike
(`docs/superpowers/plans/2026-12-09-pdfium-wasm-spike.md`). Other planned
artifacts name their plan. Unmarked paths exist at this revision.

| # | Gate item | Required evidence |
| --- | --- | --- |
| 1 | **Headers and CSP** | `packages/server/src/security-headers.ts` test (planned, Plan 1d): `script-src 'self' 'wasm-unsafe-eval'`, `worker-src`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`, `nosniff`, referrer, permissions policy; `apps/flowdoc-app/internal/httpserver/security_headers.go` test (planned, Plan 1d) covers SPA, `/api`, `/bff`, and SSE flush. Node owns API CSP; Go owns SPA/proxy CSP; no duplicate conflicting headers (plan ruling R1). No COOP/COEP unless threads are proven (R2). |
| 2 | **Worker isolation** | Dedicated worker served from a same-origin URL (not a blob) with worker-response CSP `connect-src 'none'`, engine bytes transferred from the main thread after a hash check (no worker fetch), forbidden-global test, network trace with no non-static request, terminate-on-close/panic/OOM, no cross-document state (TH-10, TH-14). |
| 3 | **Resource caps** | The §4 values are enforced; bomb/huge/truncated fixtures return typed errors; worker terminates and the UI recovers; 500-page memory test under 400 MB (TH-06/TH-07/TH-08). |
| 4 | **Active-content policy** | §5 rows are denied; `PDF_ENABLE_V8=OFF` and `PDF_ENABLE_XFA=OFF` are asserted in the build (or the prebuilt package's configuration is recorded and verified); malicious fixtures execute nothing and make no request (TH-02/TH-03/TH-04). |
| 5 | **Supply chain** | Pinned PDFium revision + SHA-256; `cargo audit`/`cargo deny check` (planned, Plan 1d); `npm run security:check` and `npm run security:sbom` (planned, Plan 1d); license allowlist includes the engine license and any bundled font license; notices updated; CI `security` job (planned, Plan 1d) separate from `pdfium-wasm` (planned, M0) (TH-15). |
| 6 | **Audit and observability** | Upload/view/download/annotation CRUD/worker failure emit the §6 contract with identifiers only and 365-day retention; metrics for parse failures, worker crashes, OOM, and CSP violations; a test asserts no content in the serialized record. |
| 7 | **Kill switch** | The `PDF_FEATURE_ENABLED` (Node) and `BFF_PDF_ENABLED` (Go) flags, surfaced as `pdfEnabled` in the existing `GET /bff/config`, are planned (Plan 2/4) and default to `false` until sign-off. The SPA refetches `/bff/config` on focus and before opening a PDF; a runtime false rejects PDF upload with a typed 503, closes any open viewer, renders the block as a file icon, and purges the encrypted thumbnail cache without a deploy. Downloads remain available as `attachment` + `no-store` for data recovery. |
| 8 | **Serving and cache** | `packages/server/src/pdf-serving.ts` (planned, Plan 1d) returns `Content-Disposition: attachment`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` for PDFs; image behavior unchanged; encrypted IndexedDB cache verified with no plaintext; logout/delete purge (TH-13). |
| 9 | **Server parse isolation** | Server-side `pdf-lib` metadata parsing (`processPdf` in `packages/server/src/assets.ts`) runs off the request event loop — a worker thread or equivalent isolation with a hard deadline that can actually preempt the parse — before `PDF_FEATURE_ENABLED` is enabled in any production deployment. v1 accepts the cooperative `PDF_PARSE_BUDGET_MS` deadline as input-bounded (15 MiB byte cap, 500-page cap, per-actor `/api` rate limits) only while the feature stays disabled; the exact condition and follow-up are recorded in §8. Evidence: the isolation implementation plus a test proving the event loop stays responsive (or the request is aborted) during a worst-case ≤15 MiB crafted-PDF parse. |

### Gate commands

Run from the repository root once the named plans land (the exact test filenames
for Plan 2/3 arrive with those plans):

```bash
# planned, Plan 1d
npm test -w @lexical-collab/server -- src/security-headers.test.ts src/pdf-serving.test.ts
# existing suite; the header tests are planned, Plan 1d
(cd apps/flowdoc-app && go test ./...)
# planned, Plan 2/3
npm test -w flowdoc -- src/pdf
# planned, M0
npm test -w pdfium-wasm
# planned, Plan 1d
npm run security:check
npm run security:sbom
# planned, Plan 4
node scripts/pdf-e2e.mjs
```

The Playwright run uses Chromium and WebKit against the isolated app stack. A red
`pdfium-wasm` (planned, M0), `security` (planned, Plan 1d), or PDF E2E (planned,
Plan 4) job blocks the feature.

### Security corpus

Fixtures are generated or public/permissively licensed, never customer data. At
minimum the PDF security subset contains: JS/OpenAction, Launch, URI, SubmitForm,
embedded file/portfolio, XFA, AcroForm, encrypted, malformed font/CMap, stream
bomb, object bomb, huge page, truncated/bad-xref/polyglot, and hostile text.
Annotation-geometry abuse is covered by the server API abuse tests, not a PDF
fixture. Provenance (source URL, license, retrieval date, SHA-256) is recorded
with the corpus; see the spec's "Corpus and provenance".

## 8. Residual risks and open items

| Risk | Status | Mitigation / owner |
| --- | --- | --- |
| PDFium memory-safety bug inside the browser sandbox | Accepted residual | Worker isolation, 400 MB ceiling, terminate/replace, pinned updates. Browser sandbox is the last line. |
| Plaintext comments/annotations in Postgres | Accepted, existing posture | DB/backup encryption + ACLs; separate encryption slice if required. |
| Thumbnail cache readable with a compromised browser profile | Accepted | Per-device non-extractable key; clear on logout/delete; documented as local hygiene. |
| Audit is append-only, not tamper-evident | Accepted, shared with ADR 0017 | Incident review uses DB access controls; hash chaining is a future platform decision. |
| Client-side PDF rendering exposes plaintext to the user's own browser | Inherent | Not a boundary; the user is authorized to read the document. |
| `ASSET_MAX_BYTES` default is 10 MiB, below the 15 MiB design envelope | Open config item | Set `ASSET_MAX_BYTES=15728640` where the full envelope is required; the 15 MiB startup ceiling already holds. |
| Server-side `pdf-lib` metadata parsing runs on the Node request event loop; the cooperative `PDF_PARSE_BUDGET_MS` deadline is checked between parse steps and **cannot preempt pdf-lib's synchronous parse**, so a crafted ≤15 MiB PDF can block the event loop for the parse duration | Accepted for v1 as input-bounded (15 MiB byte cap, 500-page cap, per-actor `/api` rate limits); **release blocker** — PDF must not be enabled in production before this closes | Follow-up: move `processPdf` into a worker thread (or equivalent isolation) with a hard preemptive deadline before any production deployment enables `PDF_FEATURE_ENABLED`, and prove the event loop stays responsive during a worst-case ≤15 MiB crafted-PDF parse. Owner: server workstream; tracked as the **Server parse isolation** gate rows (§7 item 9 and the `docs/SECURITY.md` PDF release gate). |
| OFL-1.1 font license not yet in the allowlist | Open if a Noto pack ships, gate item 5 | Add the license and notice in Plan 1d Task 4; do not ship fonts without it, or record the system-font decision. |
| PDF audit/metrics implementation (Plan 5) and the exact audit table | Open, gate item 6 | Land before enabling `PDF_FEATURE_ENABLED`; the contract in §6 is the acceptance test. |
| CSP violation metric collection needs a client-to-server report path | Open, gate item 6 | Prefer counting only directive names, never blocked URLs; if no path exists, assert zero violations in E2E and record the gap. |

## 9. Change control

Adding any of the following requires an update to this document and a security
review, not just a code change: forms or signatures, OCR or text extraction,
server-side rendering, remote PDF URLs or external streams, a larger file/page
cap, a shared worker pool, threads/`SharedArrayBuffer` and COOP/COEP, a service
worker, PDF export or flattening, or any new persistent PDF-derived data.
Tightening a §4 value, narrowing §5, or removing a data field does not need
prior review, but the verification must still pass.
