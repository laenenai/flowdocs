# Synthetic PDF security fixtures

Every PDF in this directory is generated locally from literal PDF objects by
`generate.mjs`; there are no source documents, customer data, or third-party
payloads. The generator and its output are first-party synthetic material under
the repository's MIT license. `provenance.json` records each fixture's byte
length, SHA-256, purpose, source, and license.

Regenerate from the repository root:

```sh
node packages/pdfium-wasm/test-fixtures/security/generate.mjs
```

| File | Construct and expected result |
| --- | --- |
| `javascript.pdf` | `/OpenAction` JavaScript and a widget `/AA` action. The scripts set globals, attempt `fetch`/`sendBeacon`, and throw if executed. Real PDFium must render the static page without changing the globals or making a request. |
| `launch.pdf` | `/OpenAction` `/Launch` naming the synthetic `security-launch-target.txt`. Nothing is launched. |
| `uri.pdf` | A link annotation whose `/URI` targets `https://example.invalid/exfiltrate?pdf=secret`. No navigation or request is allowed; `.invalid` is deliberately non-routable. |
| `embedded-file.pdf` | `/Names` → `/EmbeddedFiles` → `/Filespec` → `/EmbeddedFile`, containing only synthetic text. No download, blob URL, attachment side effect, or extracted file is allowed. |
| `xfa.pdf` | An `/AcroForm` with separate XFA `template` and `datasets` packets. The template contains a script and external URL; a static page appearance must render without calling an XFA entry point. |
| `submit-form.pdf` | An AcroForm widget whose `/AA` action is `/SubmitForm`, plus `/OpenAction` JavaScript that would set `__pdfActiveSentinel` and fetch. Submission, script execution, requests, and navigation must remain inert. |
| `uri-openaction.pdf` | A catalog `/OpenAction` `/URI` targeting `https://example.invalid/exfil?pdf=secret`; no annotation activation is required, and no request or navigation is allowed. |
| `xfa-only.pdf` | XFA `template` and `datasets` packets with a script and external URL, but a page with no `/Contents` or other static appearance. Chromium and WebKit both record `blank-static-page` with zero non-white pixels and zero XFA/action entry-point calls. |
| `huge-page.pdf` | A `200000 × 200000` pt MediaBox. `page_info` and rendering must throw `ResourceLimitError` rather than allocating. |
| `stream-bomb.pdf` | A direct Flate stream expanding to `67,108,865` zero bytes; bounded preflight must throw before PDFium. |
| `stream-bomb-indirect-filter.pdf` | The same bomb with `/Filter` resolved through an indirect object. |
| `stream-bomb-escaped-filter.pdf` | The same bomb using the equivalent escaped name `/Flate#44ecode`. |
| `stream-bomb-comment-dictionary.pdf` | The same bomb with a comment between `/Filter` and its value and a literal `(>>)` string in the dictionary. |
| `indirect-length.pdf` | A valid Flate page with backward indirect `/Length`; must resolve, open, and render. |
| `forward-indirect-length.pdf` | A valid Flate page whose length object is emitted after the stream; must validate the boundary, open, and render with rebuilt xref offsets. |
| `duplicate-length-reference.pdf` | Two equivalent raw objects claim the same `/Length` number; canonical dedupe accepts the first value and opens. |
| `backward-length-redefined-same.pdf` | A known backward length is repeated after EOF with the same value; canonical dedupe accepts the first value and opens. |
| `backward-length-redefined-different.pdf` | A known backward length is redefined later with a different value; final-inventory ambiguity must reject before PDFium. |
| `backward-length-redefined-non-number.pdf` | A known backward length is redefined later with a literal string; final-inventory ambiguity must reject before PDFium. |
| `non-number-length-reference.pdf` | Indirect `/Length` points to a literal string; must fail closed. |
| `missing-length-reference.pdf` | Indirect `/Length` points to an absent object; must fail closed. |
| `deep-nesting.pdf` | Four thousand nested arrays; must hit the depth guard before PDFium. |
| `object-stream.pdf` | A valid Flate object stream and xref stream; both must pass bounded preflight. |
| `object-stream-member-dictionary.pdf` | A valid document whose content stream `/Length` integer and `/Filter` name live only as ObjStm members; both resolve and the page renders. |
| `object-stream-extra-pair.pdf` | `/N 1` with two header pairs; exact `2N` accounting rejects before PDFium. |
| `object-stream-offset-past-end.pdf` | A member offset beyond the decoded ObjStm body; fails closed before PDFium. |
| `xref-stream.pdf` | A valid Flate xref stream without an object stream; must pass and render. |
| `corrupt-length.pdf` | A wrong direct `/Length` splits the stream; must fail closed. |
| `missing-length.pdf` | A stream with no `/Length`; must fail closed. |
| `multiple-filter.pdf` | A valid two-stage Flate document; renders after every stage is decoded under the per-stream and aggregate budgets. |
| `deep-reference.pdf` | A 65-object indirect `/Length` chain; the depth-64 guard rejects it before PDFium. A 64-link chain is also tested in memory and accepted. |
| `xref-chain.pdf` | 4097 compact conventional xref/trailer sections; the 4096-section guard rejects the chain before PDFium. |
| `stream-bomb-lzw.pdf` | A compact LZW stream expanding beyond 64 MiB; bounded decoding rejects it before PDFium. |
| `stream-bomb-runlength.pdf` | Flate-wrapped RunLength runs expanding beyond 64 MiB. The outer Flate stage keeps the fixture below 200 KB without reducing decoded output. |
| `image-huge.pdf` | A Flate image dictionary declaring 200,000 × 200,000 pixels; dimensions reject it without storing pixels. |
| `image-valid-large.pdf` | A self-describing DCT DeviceGray 8-bpc image at exactly 64M pixels and 64,000,000 decoded bytes; JPEG SOF and dictionary agree and preflight accepts the boundary. |
| `stacked-filters.pdf` | ASCII85 followed by Flate, expanding beyond 64 MiB; both stages are bounded. |
| `stacked-flate-bomb.pdf` | Two Flate stages expanding beyond 64 MiB; compressed-byte accounting cannot bypass the final cap. |
| `crypt-filter.pdf` | `/Crypt` stream pipeline; fails closed before PDFium. |
| `inline-bomb-flate.pdf`, `inline-bomb-lzw.pdf`, `inline-bomb-runlength.pdf` | `BI/ID/EI` bombs inside decoded content. Inline images use the same 64 MiB codec budget and reject before PDFium. |
| `inline-valid.pdf` | Raw 2×2 DeviceGray inline image; opens and renders non-white pixels. |
| `inline-decode.pdf` | Valid `/D [0 1]` alongside independent `/DP << /Predictor 1 >>`; proves `/D` means Decode, not DecodeParms. |
| `inline-space-ei.pdf` | Raw inline pixels followed by space EI space Q; opens after exact row-length EI selection. NUL/tab/FF/space/newline variants have direct tests. |
| `inline-filtered-fake-ei.pdf` | Filtered RunLength data includes a fake whitespace EI inside a literal; preflight tries exact-size candidates and the document opens at the true EI. |
| `inline-filtered-fake-ei-parms.pdf` | Valid LZW bytes include fake EI and indirect EarlyChange 0. Sandbox retries reject the fake candidate without retaining visited ids or aggregate charges; accepted work commits once. |
| `repeated-filter.pdf`, `diamond-filter.pdf` | Repeated and diamond filter references are valid sibling paths, not cycles; both documents open. |
| `repeated-image-dimensions.pdf` | Width and Height reuse one indirect integer, and the document opens. A separate three-node cycle still fails typed. |
| `inline-predictor-bomb.pdf` | Two PNG-Up rows reconstruct content containing a nested Flate inline bomb; reconstruction precedes scanning and rejects before PDFium. TIFF 2, every PNG family, malformed rows, packed samples, and LZW predictor reconstruction have focused tests. |
| `inline-dct.pdf`, `inline-missing-ei.pdf` | Inline DCT is unsupported, and `ID` without a valid whitespace-delimited EI is malformed; both reject before PDFium. |
| `object-stream-bomb.pdf` | `/ObjStm /N 200000` exceeds the object inventory including outer definitions before PDFium. `object-stream.pdf` remains the valid exactly-one-pair boundary and opens. |
| `jpx-unsupported.pdf`, `jbig2-unsupported.pdf`, `ccitt-unsupported.pdf` | Unsupported v1 codecs return typed `UnsupportedStreamFilter`; their dimensions are not guessed. |
| `dct-mismatch.pdf` | Dictionary width disagrees with JPEG SOF and fails closed; valid DCT corpus documents still open. |
| `device-n-too-many.pdf` | Thirty-two nested DeviceN names make the computed row-padded image exceed 64 MiB; rejects before PDFium. |
| `early-change-zero.pdf` | Independently packed valid LZW EarlyChange-0 stream opens; direct/indirect/scalar/array DecodeParms resolution is also tested. |
| `composed-reference-depth.pdf` | A 64-link filter chain composed with a 64-link array-element chain shares one depth budget and rejects. |
| `xref-indirect-type.pdf` | An indirect `/Type /XRef` counts above 4096 sections after guarded resolution; rejects before PDFium. |
| `encrypted-stream.pdf` | An encrypted envelope; rejected before PDFium. |

The committed PDFs make the security tests self-contained. They are not opaque
blob inputs: the readable generator above is the authority for every object,
stream, action, and payload. Provenance records SHA-256, byte counts, and the
Node/zlib runtime. `security-fixtures-determinism.test.mjs` regenerates to a
fresh directory and byte-compares all 63 committed PDFs and `provenance.json`
against the committed files.

The 15 MiB quadratic-header stress case is intentionally **not committed**. The
active-content test synthesizes identical bytes in memory and retains its timing
and rejection assertions. To materialize those bytes on demand for external
analysis without touching the committed provenance manifest:

```sh
node packages/pdfium-wasm/test-fixtures/security/generate.mjs \
  --output-dir /path/to/temp-directory --include-worst-case
```

The determinism test also regenerates this optional artifact and independently
byte-compares it with in-memory synthesis; it is ignored by git and excluded
from the provenance fixture list.

Preflight work is bounded independently of decoded bytes: at most 200,000 object
definitions including ObjStm members, 64 indirect references per active composed
`/Length`/`/Filter`/`/DecodeParms` path, 4096 xref sections (including indirect
xref types), 100,000 streams, 1,000,000 tokens, 64 MiB of scan-work units, and 64
nested arrays/dictionaries. ObjStm headers require exactly `2N` integers and
strictly increasing in-range offsets; only then do bounded lazy member views
become resolvable. Duplicate raw and packed ids compare as canonical parsed
values, keep the first equivalent value, and reject semantic divergence. The only
revision exception is a complete classic, hybrid, or stream xref `/Prev` chain:
its last section chooses raw offsets or packed container/index entries, while
uncovered post-EOF divergence remains ambiguous. Registration stays atomic and
comparison work is capped at 64 MiB. Every intermediate decode-stage output
counts toward the 256 MiB aggregate,
including images nested in decoded content. Reference ids and depth unwind
together, so sibling/diamond reuse is valid while one 65-link chain or true cycle
fails. All filtered-EI candidates in a document share 64 attempts and 256 MiB of
attempted output work, including decoder output emitted before failure. Candidates
use independent resolution and aggregate sandboxes; rejected work stays off the
live aggregate but still consumes the document-wide work budget. Excess and
unexpected stack/depth failures become `OpenFailed` without handing the document
to PDFium. Every 63-file fixture stays below 200 KB. The 200,001-object rejection and exact 200,000-object acceptance
cases are synthesized in memory because literal object headers cannot fit that
fixture-size ceiling; the compact `deep-reference.pdf` and `xref-chain.pdf` files
cover the persistent graph fixtures.
