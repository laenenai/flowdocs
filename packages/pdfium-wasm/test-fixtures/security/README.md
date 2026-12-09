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
| `huge-page.pdf` | A `200000 × 200000` pt MediaBox. `page_info` and rendering must throw `ResourceLimitError` rather than allocating. |
| `stream-bomb.pdf` | A direct Flate stream expanding to `67,108,865` zero bytes; bounded preflight must throw before PDFium. |
| `stream-bomb-indirect-filter.pdf` | The same bomb with `/Filter` resolved through an indirect object. |
| `stream-bomb-escaped-filter.pdf` | The same bomb using the equivalent escaped name `/Flate#44ecode`. |
| `stream-bomb-comment-dictionary.pdf` | The same bomb with a comment between `/Filter` and its value and a literal `(>>)` string in the dictionary. |
| `indirect-length.pdf` | A valid Flate page with indirect `/Length`; must resolve, open, and render. |
| `object-stream.pdf` | A valid Flate object stream and xref stream; both must pass bounded preflight. |
| `xref-stream.pdf` | A valid Flate xref stream without an object stream; must pass and render. |
| `corrupt-length.pdf` | A wrong direct `/Length` splits the stream; must fail closed. |
| `missing-length.pdf` | A stream with no `/Length`; must fail closed. |
| `multiple-filter.pdf` | A valid two-stage Flate document; renders while only compressed bytes are counted and expansion remains a named residual. |
| `encrypted-stream.pdf` | An encrypted envelope; rejected before PDFium. |

The committed PDFs make the security tests self-contained. They are not opaque
blob inputs: the readable generator above is the authority for every object,
stream, action, and payload. Provenance records SHA-256, byte counts, and the
Node/zlib runtime. `security-fixtures-determinism.test.mjs` regenerates to a
fresh directory and byte-compares all 17 PDFs and `provenance.json` against the
committed files.
