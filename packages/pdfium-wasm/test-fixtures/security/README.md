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
| `stream-bomb.pdf` | A FlateDecode content stream compressing exactly `67,108,865` zero bytes (64 MiB + 1). Bounded preflight must throw `ResourceLimitError` before PDFium opens it. |

The committed PDFs make the security tests self-contained. They are not opaque
blob inputs: the readable generator above is the authority for every object,
stream, action, and payload, and the provenance hashes detect drift.
