# PDF/WASM threat model and data classification

- **Status:** Draft for security review; Task 5 engine evidence is recorded, but
  this is not production sign-off. This document is the review authority for
  every PDF workstream; a change that weakens a control here needs security
  review before merge. PDF remains disabled until the complete §7 gate is green.
- **Date:** 2026-12-09; Task 5 evidence added 2026-12-10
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
facade in `packages/pdfium-wasm`; no `unwrap()` on untrusted bytes;
every failure becomes a typed `PdfError` (`OpenFailed`, `RenderFailed`,
`TextFailed`, `ResourceLimitExceeded` (JavaScript error name
`ResourceLimitError`), `EncryptedUnsupported`). Parsing runs in the
dedicated worker, never on the main thread. The worker is terminated and replaced
on panic, OOM, or a missed deadline; state is never reused. The engine revision is
pinned (TH-15) and updated deliberately with a corpus re-run.

**Verification:** `packages/pdfium-wasm/tests/open.test.mjs`,
`render.test.mjs`, and `text.test.mjs`; the malformed/truncated
corpus in `scripts/pdf-corpus` (qpdf and hex edits) returns typed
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

**Verification:** `packages/pdfium-wasm/tests/active-content.test.mjs` drives the
real engine with generated `/OpenAction` JavaScript, widget `/AA`, `/Launch`, and
`/URI (https://example.invalid/)` fixtures. Host spies observe zero
fetch/XHR/beacon/WebSocket/EventSource calls, navigation/`window.open`, downloads,
child-process spawn/exec variants, and write-capable filesystem effects while every
page renders. The Node JavaScript/XFA sentinels observe only the Node host realm
and are supplementary, not execution-proof for an embedded V8 realm. The actual
no-JavaScript claim rests on the committed CI assertion: the exact upstream recipe
(`pdf_enable_v8=false`; the C++ config has no V8 isolate), pinned artifact hashes,
and no action entry points in the facade.

R3 closes the browser-boundary evidence gap. `scripts/pdf-probe/active-content.spec.ts`
opens the JavaScript, Launch, URI-link, embedded-file, XFA+static, SubmitForm,
`/OpenAction` `/URI`, and XFA-only fixtures in both Chromium and WebKit through the
real worker/facade/engine. It observes every browser request, popup, download,
dialog, and frame navigation. No document request escapes an exact static
app/engine/facade/PDF allowlist; no other side effect or navigation occurs, and the
page and worker sentinels stay zero. A test-initiated `fetch` positive control is
observed and rejected by the same unexpected-request classifier; no malicious
positive-control fixture is committed.

### TH-03 Embedded files and portfolios

**Asset:** A1, A8, the server's object store.

**Threat:** A PDF embeds another file (attachment, portfolio, `/EmbeddedFile`) and
the viewer lists, extracts, executes, or re-uploads it, turning the viewer into a
file-distribution or malware path.

**Control:** The facade exposes no attachment enumeration or extraction. The
viewer has no attachment list, download control, or blob URL for embedded files.
Upload accepts one PDF body and stores it as one asset; it never recurses into
portfolios. Export returns the original PDF bytes only.

**Verification:** the generated `embedded-file.pdf` contains an
`/EmbeddedFiles` name tree, `/Filespec`, and `/EmbeddedFile`. The real-engine
security test renders it and observes zero network, URL/blob creation, anchor
clicks, process launches, and filesystem writes. Its synthetic payload and
filename are checked against every exposed facade result (page count/info, text,
and pixels), not merely against the input. The facade exposes no attachment API.
Portfolio coverage,
DOM/asset-row assertions, and the archive round-trip remain separate UI/server
release-gate evidence; this task does not claim them.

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

**Verification:** the generated `xfa.pdf` carries separate XFA template/datasets
packets and a static page appearance. In the observed pinned engine it opens and
renders that static content; no `UnsupportedXfa` error is thrown. Spies around
`FPDF_LoadXFA`, all XFA packet APIs, form-environment initialization, and document
JavaScript actions record zero calls. Every listed export must exist and be
wrapped; absence now fails setup instead of silently making the assertion vacuous.
Network/script/download/navigation spies stay empty. CI asserts
`pdf_enable_xfa=false` in the exact upstream recipe. The browser probe additionally
opens `xfa-only.pdf`, whose only page has no `/Contents`. Chromium and WebKit both
record the defined `blank-static-page` outcome: one 612×792 pt page, zero non-white
pixels, zero XFA/form/document-action entry-point calls, unchanged sentinels, and no
browser side effects. This is a blank static fallback, not dynamic XFA rendering or
a generic open failure. No viewer DOM form or input is created by this worker path.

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

**Control:** §4 sets the release-gate targets: 15 MiB file, 500 pages, 64 MiB
decoded per stream, 256 MiB decoded per document, 200,000 objects, nesting depth
64, and a 400 MB worker ceiling. The facade enforces the 15 MiB input cap with a
conservative object-aware tokenizer: comments, nested/escaped literal strings,
hex strings, escaped `#xx` names, arrays, dictionaries, and indirect references
are parsed before stream bytes are counted. `/Length`, `/Filter`, and filter-array
entries resolve through indirect objects with one composed-path depth counter.
Object ids are pushed only while descending a single reference chain and popped
when that lookup completes, so repeated siblings and diamonds resolve while true
A→B→A cycles still fail.
Conventional object streams and xref streams use the same bounded codec pipeline.
Every `/ObjStm` adds its resolved `/N` to the 200,000-object inventory before the
cap check, and its `/First` header must contain exactly `2N` non-negative integer
operands. Member offsets must strictly increase and stay inside the decoded body.
Only after the complete header validates are members registered atomically as
bounded lazy views; a reference parses exactly its declared slice and rejects
trailing content. `/Length`, `/Filter`, `/Type`, dimensions, and other references
into these members use the shared resolution guard. Duplicate ids are compared
as parsed canonical values: dictionary order, whitespace/comments, numeric
spelling, escaped names, and equivalent literal/hex string encodings do not create
false differences; arrays and references retain order and identity, and duplicate
raw streams also require identical bytes. Equivalent definitions resolve through
the first value while every definition still counts toward inventory; any
semantic difference is a typed ambiguity. A complete `startxref` chain supplies
the only revision exception: classic tables, hybrid `/XRefStm` links, and decoded
xref streams follow `/Prev`, with the last section winning by raw offset or packed
container/index. Definitions outside that chain remain subject to canonical
ambiguity checks, so bytes appended after EOF cannot silently introduce a new
value. Xref-selected and equivalent ObjStm registration stays atomic, bounded by
/N and pair/offset rules, MAX_OBJECTS, and the 64 MiB comparison-work cap.
`/DecodeParms` scalar/array forms resolve through the same guard; LZW
`/EarlyChange` must be 0 or 1. One visited set and depth counter is shared through
each stream's filter, parms dictionary, parameter values, image metadata,
DeviceN/ICCBased color spaces, and ObjStm operands. Both ids and depth unwind in
one `finally`, so the depth cap applies to each active path rather than cumulative
sibling resolutions. Inventory is one left-to-right pass with no
raw-candidate/suffix re-scan. True forward `/Length` uses one provisional
`endstream`/`endobj` boundary and validates it after the forward scalar is
inventoried. Every indirect `/Length`, including one already resolved backward
during the scan, is retained and revalidated after ObjStm member registration and
the complete object inventory. Missing or malformed member references,
uncovered divergent duplicates, and any disagreement with the actual stream
boundary fail closed. Tokenization is hard-budgeted at 200,000 object definitions, 64 indirect
`/Length`/`/Filter` reference links, 4096 conventional or stream xref sections,
100,000 streams, 1,000,000 tokens, 64 MiB of scan-work units, and container
nesting depth 64. Reference resolution is iterative and cycle-checked; budget
excess becomes `OpenFailed`/`ResourceLimitError` before PDFium. An unexpected
JavaScript stack/depth `RangeError` is normalized to the same typed boundary. A
stream without a conclusive dictionary/length/filter, an ambiguous or missing
reference, or any `UnsupportedStreamSyntax` condition fails closed as
`OpenFailed`; encrypted files are also rejected before PDFium. Raw streams count
their raw bytes. Filter arrays run left to right with 64 MiB output at every stage;
**every intermediate and final stage output** is added to the 256 MiB cumulative
document budget before the next stage. Flate (bounded pako chunks), LZW,
RunLength, ASCIIHex, and ASCII85 are decoded in JavaScript. Every Flate/LZW stage
then reconstructs its declared predictor before downstream content is scanned:
TIFF 2 and PNG 10–15 (None/Sub/Up/Average/Paeth/optimum-per-row), with resolved
`/Colors`, `/BitsPerComponent` (1/2/4/8/16), and `/Columns`. Exact row sizes are
computed before allocation; partial rows, invalid filters, and unknown predictors
fail closed, and both the transformed and reconstructed outputs are cumulatively
charged. DCT terminates an XObject pipeline and is accounted from JPEG SOF0/1/2/3,
SOF5/6/7, SOF9/10/11, or SOF13/14/15 precision, height, width, and component
count; dictionary dimensions/color/BPC must agree when present and a
missing/malformed SOF fails closed. JPX, JBIG2, and CCITT are unsupported in v1
and return typed `UnsupportedStreamFilter`; dimensions are never guessed.
Dictionary-accounted images charge `height × ceil(width × bitsPerComponent ×
components / 8)`, including DeviceN's nested component-name count. Image pixels
are capped at 64M, and width/height/BPC must be positive safe integers.

Every decoded and predictor-reconstructed non-image stream is scanned
conservatively for `BI ... ID ... EI` inline images using PDF tokens (literal and
hex strings do not create operators). Attribute abbreviations distinguish `/D`
(`/Decode`) from `/DP` (`/DecodeParms`); dimensions, filters, and decode parameters
share the same accounting. EI accepts ordinary PDF whitespace around the marker.
Unfiltered images compute their exact row-padded data length and require EI there.
Filtered images test whitespace-delimited candidates and accept only one whose
bounded decode has exactly the expected length; otherwise the stream fails
closed. All inline images in one document share 64 candidate attempts and 256 MiB
of attempted candidate-output work. Every decoder reports output as it is
produced, including before malformed-stream failure, so partial work cannot evade
that document-wide budget. Each candidate runs in a forked resolution context
against a tentative aggregate total. Failed attempts discard their context and
tentative aggregate charges but retain their document-wide attempted-work charge;
the accepted attempt commits its context and aggregate charges once. Retrying
therefore cannot bypass either decode-work or aggregate limits. Inline Flate/LZW/RunLength/raw images are accounted; all inline image
codecs, including DCT, are rejected in v1. A recognized `ID` without a well-formed
`EI` fails closed. `/Crypt`, unknown
filters, invalid dimensions, and codecs after an image codec also fail closed.
The R2 scope is the object inventory including object streams, plus the
reference-depth budget for preflight resolution paths; PDFium's internal
page/resource traversal is bounded by object count, the memory ceiling, and the
deadline. The main thread also enforces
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

**Verification:** four generated Flate bombs (direct, indirect `/Filter`,
`/Flate#44ecode`, and comment-delimited with a literal `(>>)` string) each expand
to 67,108,865 bytes and return `ResourceLimitError` /
`ResourceLimitExceeded` before PDFium. Valid backward and forward indirect-length,
object-stream, xref-stream, and nested-Flate documents still open and render.
Wrong/missing lengths, non-number lengths, duplicate/ambiguous references, invalid
Flate, and encrypted envelopes return `OpenFailed`. A 15 MiB repeated-header
quadratic attack rejects in under the five-second load-tolerant wall-clock bound in the test environment with zero
`FPDF_LoadMemDocument` calls; 4,000 nested arrays hit the depth guard before
PDFium. Exactly 200,000 minimal object definitions pass, 200,001 definitions,
65-link `/Length` and `/Filter` chains, and 4097 xref sections reject typed and
within the five-second load-tolerant wall-clock bound with zero engine opens. LZW, Flate-wrapped RunLength,
ASCII85+Flate, and double-Flate bombs hit the same 64 MiB per-stream cap; the
200,000-square-pixel image rejects by dimensions while exactly 64M DeviceGray
8-bpc pixels (64,000,000 bytes) is accepted. DCT SOF/dictionary mismatches and
missing SOF fail closed; JPX/JBIG2/CCITT and inline DCT return typed unsupported
errors before PDFium. A 32-name DeviceN image exceeds its computed image budget,
and a 1×64,000,000 one-bit row-padded image accounts to exactly 64,000,000 bytes.
Inline Flate/LZW/RunLength bombs fail before PDFium while a small raw inline
image opens and non-white pixels render. ObjStm `/N` overflow, extra header pairs,
and out-of-range offsets reject before PDFium; the valid N=1 object stream opens,
and a document whose stream `/Length` and `/Filter` are packed members opens and
renders. Five two-stage streams prove intermediate outputs count toward 256 MiB
even when finals are tiny.
`DecodeParms` direct/indirect/scalar/array EarlyChange-0 vectors and an actual
valid EarlyChange-0 document pass. TIFF and every PNG filter family have
independent reconstruction vectors, including packed samples and malformed rows.
A two-row PNG-Up Form bomb reconstructs to an inline Flate bomb and rejects before
PDFium; LZW-predicted ObjStm bytes also validate after reconstruction. Independent
64-link DecodeParms and Predictor paths are accepted while one 65-link chain
rejects; 65 one-link siblings, diamonds, and composed filter chains are covered,
along with indirect `/Type /XRef` sections and true cycles.
Valid inline `/D`, ordinary-whitespace EI (NUL/tab/FF/space/newline), and filtered
data containing a fake EI open after exact-size selection. An LZW fake-EI vector
resolves indirect EarlyChange only on its accepted candidate, and an exact
256 MiB aggregate boundary passes without committing the rejected attempt's
prefix work. Corrupt Flate instrumentation observes more than 1 MiB produced
before failure, and retries spanning two inline images exhaust the shared
64-attempt budget with attempted bytes recorded. Sixty-five malformed candidates
hit the bounded-retry failure within the five-second load-tolerant wall-clock bound. Repeated filter values,
Width/Height references, 65 one-link siblings, and diamond reuse open, while a
single 65-link chain and a direct three-node cycle fail typed. All baseline,
progressive, arithmetic, lossless, differential, and SOF15 headers pass SOF
accounting units. `/Crypt` fails closed. The approved real corpus
uses only FlateDecode and DCTDecode and still opens and renders. Chromium and
WebKit probes drive the
production worker renderer through the huge page and indirect bomb: resource
`name`/`code` survive the protocol, both queued huge-page operations reject, the
old worker terminates exactly once, and a valid document opens on a fresh worker.
Server metadata isolation/deadline and upload `415` evidence are verified
separately.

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

**Verification:** `huge-page.pdf` declares 200,000 × 200,000 pt. Both `page_info`
and `render_tile` return `ResourceLimitError` / `ResourceLimitExceeded` before a
bitmap is allocated, and the real corpus passes the 14,400 pt side and
25,000,000 pt² area caps. The worker fatal/replacement proof is shared with the
stream cap. Exact 14,400/25,000,000 boundary fixtures, measured 400 MB memory
proof, the 4096×4096 tile clamp, and the visible per-page error card remain
release-gate work; this task does not report them as measured.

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
`docs/decisions/2026-12-09-pdfium-wasm-build.md`. The worker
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
`packages/server/src/pdf-serving.ts`; no presigned URLs. The
thumbnail cache is encrypted AES-GCM with a per-device, non-extractable WebCrypto
key, keyed by asset id + page + target size + renderer version; the plaintext
never enters CacheStorage or a service worker. The cache is cleared on logout
(`POST /bff/logout` handling), asset deletion, renderer version bump, and a kill
switch; tile/page caches are memory-only and dropped on viewer close; blob URLs
are revoked on unmount.

**Verification:** `packages/server/src/pdf-serving.test.ts`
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
`packages/pdfium-wasm/vendor/pdfium/README.md`; no
floating download. The Rust workspace commits `Cargo.lock`;
`cargo audit` and `cargo deny check` against `deny.toml` run
when the Rust project exists. `npm run security:check` runs
`npm audit --audit-level=high` plus the existing
`scripts/tree-security-release-checks.mjs` manifest/license checks against
`scripts/security-license-allowlist.json` and
`scripts/security-release-manifest.json`. `npm run security:sbom` (planned,
Plan 1d) writes `reports/sbom.cdx.json` via `scripts/sbom.mjs`
(planned, Plan 1d). BSD-3-Clause is already allowed; if a Noto pack ships
(OFL-1.1), that license must be added with a notice, not silently. PDFium and any
shipped font notices go in `THIRD_PARTY_NOTICES.md`.

**Verification:** `npm run security:check` and `npm run security:sbom` (planned,
Plan 1d), `cargo audit`, and `cargo deny check` are green in the CI `security`
job; the `pdfium-wasm` job stays separate so a
Rust failure is attributable; changing the pinned SHA fails the fetch; the SBOM
contains PDFium, its transitive native libraries, fonts, and the WASM hash; the
license allowlist reports every font and engine license without an unexplained
exception.

## 4. Limits and policy values

These are the v1 release-gate values. A lower value is always allowed; a higher
value needs security review and an updated corpus run.

| Limit | v1 value | Enforcement point | Status |
| --- | --- | --- | --- |
| PDF file | 15 MiB (15,728,640 bytes) | `ASSET_MAX_BYTES` in `packages/server/src/env.ts`; `express.raw` in `api.ts`; facade `checkDecodedStreamLimits` | Existing server and facade ceilings; server default is 10 MiB |
| Pages | 500 | server metadata parse and worker `page_count` check | Gate (Plan 2) |
| Server metadata parse | 10 s cooperative deadline (`PDF_PARSE_BUDGET_MS`) | `processPdf` in `packages/server/src/assets.ts` | Existing; cooperative — cannot preempt the synchronous parse; release blocker, §8 |
| Page side | 14,400 pt (200 in) | Rust `enforce_page_limits`, called by page info and render | Implemented for displayed/MediaBox/CropBox; exact-boundary gate open |
| Page area | 25,000,000 pt² | Rust `enforce_page_limits`, called by page info and render | Implemented for displayed/MediaBox/CropBox; exact-boundary gate open |
| Decoded stream | 64 MiB per stream/inline image | object-aware facade preflight in `js/resource-limits.mjs` and bounded codecs in `js/decoders.mjs` | Implemented for raw, Flate, LZW/EarlyChange, RunLength, ASCIIHex, ASCII85, and supported pipelines; TIFF 2 and PNG 10–15 predictors reconstructed with exact row/cap checks; XObject DCT accounted from SOF0/1/2/3/5/6/7/9/10/11/13/14/15; JPX/JBIG2/CCITT and all inline codecs rejected |
| Decoded document | 256 MiB total | object-aware facade preflight | Every intermediate and final decode-stage output plus inline/DCT image charges count cumulatively |
| Objects | 200,000 per document including ObjStm members | single-pass inventory, canonical duplicate comparison, atomic bounded lazy member registration, and xref-covered revision selection | Enforced before PDFium; equivalent duplicates count and resolve first, uncovered divergence is ambiguous, exact 200,000 accepted and 200,001 rejected |
| Object references | 64 indirect links per composed preflight path | one iterative depth context per stream; ids and depth unwind together after each active lookup chain | Repeated filter values, Width/Height, 65 siblings, and diamonds resolve; a single 65-link chain and true cycles fail typed. Filter/parms/predictor/color/ObjStm lookups share active-path depth; filtered-EI candidates clone/commit transactionally. |
| Xref sections | 4096 | single-pass conventional inventory plus bounded classic/hybrid/stream `/Prev` and `/XRefStm` resolution | Enforced before PDFium; active raw offsets and packed container/index entries decide revision precedence |
| Object nesting | 64 | recursive array/dictionary nesting guard in preflight | Preflight implemented and stack-normalized |
| Image pixels | 64M pixels; source stream still subject to 64 MiB; bitmap charged at 4 B/pixel | DCT SOF or row-padded dictionary accounting | Positive integral dimensions/BPC; DeviceGray/RGB/CMYK, ICCBased-N, nested DeviceN names, and image masks; inline raw/decoded images included |
| Streams | 100,000 object definitions | single-pass preflight inventory cap | Implemented for preflight work bounding |
| Tokens / scan work | 1,000,000 tokens / 64 MiB work units | single-pass preflight cursor accounting | Implemented; excess fails closed as `OpenFailed` |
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

Task 5 did not raise or loosen any budget. The 200-inch side bounds pathological
layout surfaces independently of output zoom; 25,000,000 pt² rejects a large-area
page even when both sides are individually legal. A 64 MiB decoded-stream ceiling
prevents an accounted Flate input from expanding into the 400 MB worker budget,
and 256 MiB total permits at most four maximum-size decoded streams while retaining
headroom for engine state and pixels. These values are caps, not allocation
targets. Every accepted non-image decoded stage runs once during preflight and
again when PDFium consumes it; this duplicates CPU work, while output-capped
buffers fail at 64 MiB rather than materializing excess output. DCT pixels are not
decoded in JavaScript: JPEG SOF metadata provides the row-padded decoded-byte
charge and PDFium performs the only image decode. JPX/JBIG2/CCITT and inline image
codecs are rejected as unsupported compatibility restrictions rather than being
metered by guesses. The bounded inflater is exact direct dependency
`pako@1.0.11`
(MIT AND Zlib, both already allowlisted), shared with the existing pdf-lib
transitive dependency. Pako 2 was evaluated during the probe but rejected because
it did not finalize the CJK fixture stream; the implementation does not use it. No `/UserUnit` query exists in the vendored facade, which continues to
report the PDF default of 1; relying on it as proof that a crafted `/UserUnit` is
harmless would be inaccurate.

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
| **PDF bytes** | Original file, decrypted bytes in worker | Restricted | Ciphertext in S3 (`documents/<documentId>/assets/<assetId>/<variant>`) under a per-asset 256-bit DEK; wrapped DEK in `document_assets`; AES-256-GCM `app-aes-gcm-v1`, AAD binds asset/document/MIME/size/variant (`docs/SECURITY.md` §5) | Life of the asset/document. Delete is crypto-shred first: soft-delete row, null wrapped DEK, then best-effort delete ciphertext. Document delete cascades. Backups may retain unreadable ciphertext until they expire | Upload/download: actor, document, asset, result, request id — 365 days |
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
  "action": "<enum: upload | download | annotation.create | annotation.update | annotation.delete | worker.failure | feature.denied>",
  "actorId": "<verified sub>",
  "documentId": "<id>",
  "assetId": "<id, when applicable>",
  "annotationId": "<id, when applicable>",
  "result": "success | failure | denied",
  "requestId": "<server request id>",
  "at": "<ISO-8601>"
}
```

Rules: no PDF text, geometry, quote, body, filename, title, or key; `action`,
`result`, and error codes are enumerations; the record is written only after the
authorization check. Every PDF byte read is audited as `download`: the viewer's
fetch and a user download are the same server operation, so there is no separate
`view` action. Audit is part of a mutation: an upload whose audit insert fails is
compensated by deleting the stored asset, and annotation create/update/delete and
their success row commit in one transaction, so an unaudited mutation never
persists. Read audit (`download`) is best-effort: a readable PDF stays
downloadable during an audit-database outage and the failure is counted instead.
`feature.denied` records a kill-switch rejection. The existing `flowdoc_transfers`
table is the platform precedent for an append-only audit record, not a table to
reuse for PDF.

## 7. Verification and release gate

The gate is met only when every item below has passing evidence linked from the
release PR. The same list is summarized in `docs/SECURITY.md` §8.

**Status at 2026-12-10 (`3ab06f3`, revised):** items 1, 2, 5, 6, 7, 8, and 9
are shipped with passing evidence. R3 is closed with XFA-only and real-browser
side-effect evidence in Chromium and WebKit, plus committed positive controls
for every observer. R1 is closed: the xref `/W`/decode gaps are bounded and
images are charged at 4 B/pixel, with a 12 MP real-engine memory probe. R2's
preflight-only scope and R6's prebuilt-engine exception were accepted by
Pascal (CISO) for commit `3ab06f3`. R5 is deferred with product-owner
sign-off for desktop-first release; it is not a pass and no iPad support is
claimed. Only R4 remains open. The release decision is **NO-GO for production
enablement**; the evidence table, blockers R1–R6, and the GO conditions are in
`reports/pdf-release-gate.md`.

**Status legend:** this is a gate checklist. Plan 1d (headers, serving, CI,
supply chain) and the M0 PDFium-WASM spike are shipped at this revision, so the
paths below are unmarked; the remaining gaps are listed in §8 and in
`reports/pdf-release-gate.md`.

| # | Gate item | Required evidence |
| --- | --- | --- |
| 1 | **Headers and CSP** | `packages/server/src/security-headers.ts` test: `script-src 'self' 'wasm-unsafe-eval'`, `worker-src`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`, `nosniff`, referrer, permissions policy; `apps/flowdoc-app/internal/httpserver/security_headers.go` test covers SPA, `/api`, `/bff`, and SSE flush. Node owns API CSP; Go owns SPA/proxy CSP; no duplicate conflicting headers (plan ruling R1). No COOP/COEP unless threads are proven (R2). |
| 2 | **Worker isolation** | Dedicated worker served from a same-origin URL (not a blob) with worker-response CSP `connect-src 'none'`, engine bytes transferred from the main thread after a hash check (no worker fetch), forbidden-global test, network trace with no non-static request, terminate-on-close/panic/OOM, no cross-document state (TH-10, TH-14). |
| 3 | **Resource caps** | The §4 values are enforced; bomb/huge/truncated fixtures return typed errors; worker terminates and the UI recovers; 500-page memory test under 400 MB (TH-06/TH-07/TH-08). |
| 4 | **Active-content policy** | §5 rows are denied; `PDF_ENABLE_V8=OFF` and `PDF_ENABLE_XFA=OFF` are asserted in the build (or the prebuilt package's configuration is recorded and verified); malicious fixtures execute nothing and make no request (TH-02/TH-03/TH-04). |
| 5 | **Supply chain** | Pinned PDFium revision + SHA-256; `cargo audit`/`cargo deny check`; `npm run security:check` and `npm run security:sbom`; license allowlist includes the engine license and any bundled font license; notices updated; CI `security` job separate from `pdfium-wasm` (TH-15). |
| 6 | **Audit and observability** | Upload/download/annotation CRUD/worker failure emit the §6 contract with identifiers only and 365-day retention; metrics for parse failures, worker crashes, OOM, and CSP violations; a test asserts no content in the serialized record. |
| 7 | **Kill switch** | The `PDF_FEATURE_ENABLED` (Node) and `BFF_PDF_ENABLED` (Go) flags, surfaced as `pdfEnabled` in the existing `GET /bff/config`, are planned (Plan 2/4) and default to `false` until sign-off. The SPA refetches `/bff/config` on focus and before opening a PDF; a runtime false rejects PDF upload with a typed 503, closes any open viewer, renders the block as a file icon, and purges the encrypted thumbnail cache without a deploy. Downloads remain available as `attachment` + `no-store` for data recovery. |
| 8 | **Serving and cache** | `packages/server/src/pdf-serving.ts` returns `Content-Disposition: attachment`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` for PDFs; image behavior unchanged; encrypted IndexedDB cache verified with no plaintext; logout/delete purge (TH-13). |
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
`pdfium-wasm`, `security`, or PDF E2E (planned,
Plan 4) job blocks the feature.

### Security corpus

Fixtures are generated or public/permissively licensed, never customer data. At
minimum the PDF security subset contains: JS/OpenAction, Launch, URI, SubmitForm,
embedded file/portfolio, XFA, AcroForm, encrypted, malformed font/CMap, stream
bomb, object bomb, huge page, truncated/bad-xref/polyglot, and hostile text.
Annotation-geometry abuse is covered by the server API abuse tests, not a PDF
fixture. Provenance (source URL, license, retrieval date, SHA-256) is recorded
with the corpus; see the spec's "Corpus and provenance".

### Task 5 active-content and cap evidence (2026-12-10)

Generate the 63 committed synthetic fixtures and their hash/provenance record:

```bash
node packages/pdfium-wasm/test-fixtures/security/generate.mjs
```

The generator is the source authority; the PDFs are bounded generated artifacts,
not opaque customer/third-party samples. Their readable constructs, MIT/synthetic
license, byte counts, and SHA-256 values are in
`packages/pdfium-wasm/test-fixtures/security/provenance.json` and its README.

| Fixture | Observed real-engine behavior |
| --- | --- |
| `javascript.pdf` | `/OpenAction` and widget `/AA` render; Node-realm sentinels stay zero as supplementary evidence while build flags provide the primary control. |
| `launch.pdf` | `/Launch` renders; no process or navigation sink is called. |
| `uri.pdf` | `/URI` renders; zero request/navigation operations. |
| `embedded-file.pdf` | `/EmbeddedFiles` payload renders without extraction; zero `URL.createObjectURL` or anchor-click effects. |
| `xfa.pdf` | Static page content renders. No XFA packet/load, form-environment, or document-action entry point is called and the XFA script global remains zero. |
| `submit-form.pdf` | AcroForm `/SubmitForm` and open-action JavaScript render statically; the real-browser probes observe unchanged sentinels and no request, popup, dialog, download, or navigation. |
| `uri-openaction.pdf` | `/OpenAction` `/URI` renders statically with no request or navigation in either browser. |
| `xfa-only.pdf` | Both browsers record `blank-static-page`, zero non-white pixels, and zero XFA/action calls for the page that has no static `/Contents`. |
| `huge-page.pdf` | Page info and rendering throw `ResourceLimitError`, code `ResourceLimitExceeded`, for the 200,000 pt sides/area. |
| `stream-bomb.pdf` | Direct single-Flate bomb throws the same typed error at 64 MiB + 1 decoded bytes. |
| `stream-bomb-indirect-filter.pdf` | Indirect `/Filter` bomb resolves to the same bounded Flate path and typed error. |
| `stream-bomb-escaped-filter.pdf` | Escaped `/Flate#44ecode` bomb decodes the PDF name and throws the same error. |
| `stream-bomb-comment-dictionary.pdf` | Comment-delimited filter plus a literal `(>>)` dictionary string cannot bypass the cap. |
| `indirect-length.pdf` | Valid backward indirect scalar `/Length` resolves; the real page opens and renders. |
| `forward-indirect-length.pdf` | Scalar object follows the stream; valid rebuilt xref offsets open and render after boundary validation. |
| `duplicate-length-reference.pdf` | Two equivalent raw `/Length` definitions are canonically deduplicated and the real page opens. |
| `backward-length-redefined-{same,different,non-number}.pdf` | The equivalent post-EOF definition opens through the first value; differing numeric and non-number values are uncovered divergent definitions and fail with typed ambiguity before engine open. |
| `non-number-length-reference.pdf` | Indirect `/Length` resolves to a literal string and fails closed. |
| `missing-length-reference.pdf` | Indirect `/Length` targets an absent object and fails closed. |
| `deep-nesting.pdf` | Four thousand arrays trigger the depth-64 guard before PDFium. |
| `deep-reference.pdf` | A 65-link `/Length` chain hits the iterative depth-64 reference guard; equivalent `/Filter` chains and the accepted depth-64 boundary are exercised in memory. |
| `xref-chain.pdf` | 4097 conventional xref/trailer sections reject at the 4096-section budget before PDFium. |
| In-memory object-count inputs | 200,001 minimal object definitions reject under the five-second load-tolerant wall-clock bound with zero engine opens; exactly 200,000 pass preflight. These multi-megabyte inputs are intentionally not committed. |
| `stream-bomb-lzw.pdf` | Compact LZW coding passes the 64 MiB cap during bounded decode and rejects before PDFium. |
| `stream-bomb-runlength.pdf` | Flate-wrapped RunLength runs reject past 64 MiB; outer compression keeps the committed artifact below 200 KB. |
| `stacked-filters.pdf`, `stacked-flate-bomb.pdf` | ASCII85+Flate and Flate+Flate both decompress every stage under the cap instead of charging compressed bytes. |
| `image-huge.pdf`, `image-valid-large.pdf` | 200,000 square pixels reject; exactly 64M DeviceGray 8-bpc pixels account to a 64,000,000-byte source stream and a 256,000,000-byte bitmap charge (4 B/pixel) and pass without allocating a bitmap. |
| `crypt-filter.pdf` | `/Crypt` fails closed before PDFium. |
| In-memory quadratic-header input | Exactly 15 MiB of unterminated headers are synthesized at test time; optional generator output is gitignored and excluded from committed provenance. Rejection stays under the five-second load-tolerant wall-clock bound without an engine open call. |
| `object-stream.pdf` | Valid Flate `/ObjStm` and xref stream both pass bounded preflight and render. |
| `object-stream-member-dictionary.pdf` | Packed `/Length` and `/Filter` members resolve through lazy bounded views; the real page opens and renders. |
| `object-stream-extra-pair.pdf`, `object-stream-offset-past-end.pdf` | More than `2N` header integers and an out-of-range member offset fail before PDFium. |
| `xref-stream.pdf` | Valid Flate `/XRef` stream passes and renders. |
| `corrupt-length.pdf`, `missing-length.pdf` | Exact stream bounds are inconclusive; both fail closed with `OpenFailed`. |
| `multiple-filter.pdf` | Two valid stacked Flate filters are decoded under both stream budgets, then open and render. |
| `inline-bomb-{flate,lzw,runlength}.pdf` | Decoded content `BI/ID/EI` image data hits the same 64 MiB cap before PDFium. |
| `inline-valid.pdf` | Raw 2×2 DeviceGray inline image opens and renders non-white pixels. `inline-dct.pdf` and `inline-missing-ei.pdf` reject typed before engine open; literal/hex-string false positives and BI-without-ID controls pass preflight. |
| `inline-decode.pdf`, `inline-space-ei.pdf`, `inline-filtered-fake-ei.pdf` | Valid `/D` with separate `/DP`, space-delimited EI, and a RunLength literal containing fake EI all open. NUL/tab/FF/space/newline EI boundaries have direct preflight tests. |
| `inline-filtered-fake-ei-parms.pdf` | Valid LZW bytes encode a fake EI and indirect EarlyChange 0. The first candidate rolls back; the true candidate resolves and opens. An exact aggregate-boundary version passes only tentative-accept accounting; 65 malformed candidates fail within the retry bound. |
| `repeated-filter.pdf`, `diamond-filter.pdf`, `repeated-image-dimensions.pdf` | Repeated filters, shared Width/Height, and diamond references open. A direct three-node cycle remains a typed failure. |
| `inline-predictor-bomb.pdf` | Two PNG-Up rows reconstruct a Form/content stream containing an inline Flate bomb; typed resource rejection precedes PDFium. Direct units cover TIFF 2, PNG 10–15, malformed rows, packed samples, and LZW-predicted ObjStm reconstruction. |
| `object-stream-bomb.pdf` | Declared `/N` charges 200,000 members in addition to outer objects and rejects before pair validation or engine open. `object-stream.pdf` has exactly one header pair and opens. Pair mismatches reject in direct tests. |
| `jpx-unsupported.pdf`, `jbig2-unsupported.pdf`, `ccitt-unsupported.pdf` | Typed `UnsupportedStreamFilter` before PDFium; no guessed dimensions. |
| `dct-mismatch.pdf` | Valid JPEG SOF disagrees with dictionary Width and fails closed; the approved corpus's valid DCT images still open/render. |
| `device-n-too-many.pdf` | Thirty-two nested DeviceN names produce a row-padded size over 64 MiB and reject before PDFium. Direct tests cover a 1×64M one-bit valid row-padded boundary and malformed zero/fractional dimensions/BPC. |
| `early-change-zero.pdf` | Independently packed EarlyChange-0 page content opens; direct, indirect, scalar, and array DecodeParms forms pass preflight. |
| `composed-reference-depth.pdf`, `xref-indirect-type.pdf` | Composed 64+64 references and indirect xref typing hit their shared budgets before PDFium. |
| In-memory aggregate-stage input | Five double-Flate streams each expose a 64 MiB intermediate and tiny final bytes; cumulative staging rejects before PDFium without committing a >200 KB artifact. |
| `encrypted-stream.pdf` | The encrypted envelope is rejected before PDFium with `OpenFailed`. |

For the five active-content fixtures, `active-content.test.mjs` observes zero
calls across `fetch`, XHR, beacon, WebSocket, EventSource, `importScripts`,
`window.open`/`open`, location assignment/replacement/URI changes, blob URL
creation, download clicks, child-process spawn/exec variants, and write-capable
filesystem effects. The embedded payload is checked against all facade outputs.
JavaScript/XFA globals observe only the Node host realm and are supplementary;
the build/artifact checks above are the primary no-script evidence. XFA/action
spies require every listed export to exist and be wrapped. The real-browser cases
below include URI/OpenAction and SubmitForm. A separate determinism test regenerates
all 63 committed PDFs plus provenance under the recorded Node/zlib runtime and
byte-compares every one of the 63 PDFs and records.
The 15 MiB worst case is synthesized in memory by the active-content test; the
separate `--include-worst-case` generator option can materialize identical bytes
on demand but is gitignored and deliberately excluded from the provenance list.

### R3 real-browser active-content evidence (2026-12-10)

Run with the macOS display awake:

```bash
caffeinate -dimsu npx playwright test --config=scripts/pdf-probe/playwright.config.ts --project=chromium active-content.spec.ts
caffeinate -dimsu npx playwright test --config=scripts/pdf-probe/playwright.config.ts --project=webkit active-content.spec.ts
```

Each project passes 8/8 fixture cases. Every case attaches its complete request,
navigation, popup, download, dialog, sentinel, engine-entry-point, and stable-state
record. The document phase allows exactly the viewer HTML/worker, facade and engine
JS/WASM modules, the fixture PDF, the bounded-preflight dependency modules, and an
optional favicon; all other URLs fail. The positive-control fetch occurs only after
the document assertions and is separately asserted to be visible and unexpected.
Both engines report `blank-static-page` for XFA-only, with a 612×792 pt page,
121,176 RGBA bytes, and zero non-white pixels. All seven other fixtures report
`rendered-static-page` with 1,080 non-white pixels. Every XFA/action spy list and
browser side-effect list is empty. These proofs extend, rather than replace, the
existing render and cap/replacement probes.

The pinned build is `@hyzyla/pdfium` 3.0.1 / pdfium-lib `8046d`, PDFium
`chromium/8046`, Emscripten 6.0.0. The actual reviewed upstream build recipe is
commit `f2bed3c8bd49569a6b5c2a0df3a1ae0def3d8871`:

| Control | Recipe and facade evidence |
| --- | --- |
| JavaScript/V8 | `modules/common.py` defaults `enable_v8=False` and emits `pdf_enable_v8=false`; `custom.cpp` sets `m_pIsolate = nullptr` and `m_v8EmbedderSlot = 0`. |
| XFA | The same disabled default emits `pdf_enable_xfa=false`; the facade never calls XFA/form-fill entry points. |
| External streams | This is a host callback choice, not an embedded GN flag. The facade uses only `FPDF_LoadMemDocument`, and CI rejects `FPDF_LoadCustomDocument` in its glue. |
| Artifact identity | CI hashes `pdfium.mjs` and `pdfium.wasm` against the reviewed pin and validates provenance. |
| Active APIs | CI rejects form environment, document JavaScript action, and XFA calls in facade glue; the XFA test also spies at runtime. |

Run the assertion and engine/worker proofs:

```bash
node scripts/pdfium/assert-security-build.mjs
mise run pdf:build
mise run pdf:test
npm test -w flowdoc -- src/pdf/worker/pdfWorker.test.ts src/pdf/worker/workerRenderer.test.ts
mise run pdf:probe
```

Observed outputs after the review fix: the build assertion prints
`pdf_enable_v8=false; pdf_enable_xfa=false` and verifies both artifact hashes;
the focused security file passes 28/28 and regeneration passes 1/1; `mise run
pdf:test` passes 10 Rust tests and 55 Node tests in ten files; the worker unit
proofs pass 29/29, including structured resource `name`/`code`. The complete
FlowDoc consumer suite passes 512/512 tests in 54 files. `mise run pdf:probe`
passes all four browser cases plus 5/5 server tests in Chromium and WebKit: both
retain the original 512×512 render/ImageBitmap proof and both run the real
huge-page/indirect-bomb recovery chain with exactly one old-worker termination,
all queued rejections typed, and a successful new worker. The emitted production
worker includes its pinned loader/dependency rather than relying on unresolved
bare imports. CI runs the build assertion in the existing `pdfium-wasm` job only;
it downloads and verifies four exact-commit recipe files. Typecheck, docs checks,
`pdf:ci`, and the full supply-chain gate are also green.

## 8. Residual risks and open items

| Risk | Status | Mitigation / owner |
| --- | --- | --- |
| PDFium memory-safety bug inside the browser sandbox | Accepted residual | Worker isolation, 400 MB ceiling, terminate/replace, pinned updates. Browser sandbox is the last line. |
| Plaintext comments/annotations in Postgres | Accepted, existing posture | DB/backup encryption + ACLs; separate encryption slice if required. |
| Thumbnail cache readable with a compromised browser profile | Accepted | Per-device non-extractable key; clear on logout/delete; documented as local hygiene. |
| Audit is append-only, not tamper-evident | Accepted, shared with ADR 0017 | Incident review uses DB access controls; hash chaining is a future platform decision. |
| Client-side PDF rendering exposes plaintext to the user's own browser | Inherent | Not a boundary; the user is authorized to read the document. |
| `ASSET_MAX_BYTES` default is 10 MiB, below the 15 MiB design envelope | Open config item | Set `ASSET_MAX_BYTES=15728640` where the full envelope is required; the 15 MiB startup ceiling already holds. |
| ~~Server-side `pdf-lib` metadata parsing runs on the Node request event loop~~ | **Closed 2026-12-10** | Parsing now runs in a bounded `worker_threads` worker with a hard `worker.terminate()` deadline, a 256 MB worker cap, and admission control; the event-loop responsiveness test is in `packages/server/src/pdf-parse.test.ts`. See `reports/pdf-release-gate.md` item 2. |
| OFL-1.1 font license not yet in the allowlist | Open if a Noto pack ships, gate item 5 | Add the license and notice in Plan 1d Task 4; do not ship fonts without it, or record the system-font decision. |
| ~~PDF audit/metrics implementation (Plan 5) and the exact audit table~~ | **Closed 2026-12-10** | Migration `0014_pdf_audit_events`, atomic mutation audit, best-effort read audit, bounded counters, and the §6 contract are implemented and tested. |
| ~~CSP violation metric collection needs a client-to-server report path~~ | **Closed 2026-12-10** | Both CSPs emit `report-uri /api/csp-report`; the Go BFF forwards credential-free and Node counts bounded directive/disposition labels without recording URLs. |
| Supported-codec expansion and object-graph preflight budgets (former R1/R2, R-PDF-STREAM-CODECS, R-PDF-SYNTAX-BUDGET) | **R1 closed; R2 accepted 2026-12-10** | Every accepted decode stage and TIFF 2/PNG 10–15 reconstruction is output-bounded and cumulatively charged before inline scanning. DCT accounts only the supported SOF0/1/2/3/5/6/7/9/10/11/13/14/15 markers. Inline raw data uses exact row length; all filtered EI candidates document-wide share 64 attempts and 256 MiB of attempted output, including partial decoder output before failure. Candidates use clone/discard/accept-commit resolution and aggregate state without rolling back document-wide attempted work. ObjStm members count toward inventory and become bounded lazy views only after exact pair and increasing in-range offset validation. Xref streams have a capped `/W` row width, a separate 16 MiB decode budget, and are not charged twice; xref `/Prev` chains cannot spend the worker deadline on unaccounted expansion. Canonical-equivalent raw/packed duplicates retain the first value; covered classic/hybrid/stream xref revisions use last-section precedence, while uncovered divergent ids fail with typed ambiguity. Filter, parms, predictor, color, and ObjStm lookups share active-path depth; ids and depth unwind together so sibling/diamond paths resolve while one 65-link chain and true cycles fail. `/Crypt`, unknown filters, unresolved metadata, and malformed inline/object-stream/predictor syntax fail closed. R1 closes with 4 B/pixel bitmap charging and a real 12 MP image memory probe; R2's residual is that PDFium's own page/resource traversal depth is not capped, accepted for the preflight-only scope by Pascal (CISO) for commit `3ab06f3`. |
| JPX/JBIG2/CCITT XObjects and all inline image codecs unsupported in v1 | Intentional compatibility restriction, not an accounting residual | Return typed `UnsupportedStreamFilter` before PDFium rather than guessing metadata. The approved corpus needs only FlateDecode and DCTDecode; enabling these codecs later requires exact self-describing accounting and a new security review. |
| ~~Browser-level active-content proof (SubmitForm/DOM/network sinks) and XFA-only documents~~ | **Closed 2026-12-10 (R3)** | `active-content.spec.ts` passes all eight fixtures in Chromium and WebKit with an exact static-request allowlist, zero popups/downloads/dialogs/off-viewer navigations, unchanged sentinels, and a positive request-observer control. XFA-only is explicitly `blank-static-page` with zero ink and zero XFA/action entry points in both engines. See §7 R3 evidence. |
| **R6 / R-PDF-BUILD-INTROSPECTION** — the prebuilt PDFium WASM does not expose its compiled GN args, and artifact SHA-256 does not prove reproducibility | **Awaiting signature; not closed or accepted for production** | See [PDFIUM-BUILD-EXCEPTION.md](PDFIUM-BUILD-EXCEPTION.md) for the exact pins, compensating controls, residual risk, blast radius, and CISO acceptance text. CI checks npm tarball integrity, the upstream `8046d` asset identity, exact reviewed recipe commit, `pdf_enable_v8=false`, `pdf_enable_xfa=false`, null V8 isolate, pinned binary hashes, and active-content behavior. Do not upgrade this to a claim of binary introspection or reproducible-build attestation. A self-built, reproducible engine is required if that stronger guarantee becomes mandatory. |
| Remaining resource-gate evidence | Open outside R1/R2 | Exact page-side/area boundaries and measured 400 MB worker/500-page memory evidence remain separate TH-07/gate-item-3 work; no supported stream codec remains uncapped in preflight. |
| ~~**R-PDF-XFA-ONLY** — XFA-only static-fallback behavior was unrecorded~~ | **Closed 2026-12-10 with R3** | The generated no-`/Contents` fixture opens as a one-page blank static fallback in Chromium and WebKit; zero non-white pixels, XFA/action calls, script mutations, and browser side effects are asserted. |

## 9. Change control

Adding any of the following requires an update to this document and a security
review, not just a code change: forms or signatures, OCR or text extraction,
server-side rendering, remote PDF URLs or external streams, a larger file/page
cap, a shared worker pool, threads/`SharedArrayBuffer` and COOP/COEP, a service
worker, PDF export or flattening, or any new persistent PDF-derived data.
Tightening a §4 value, narrowing §5, or removing a data field does not need
prior review, but the verification must still pass.
