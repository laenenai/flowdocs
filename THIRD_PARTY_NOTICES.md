# Third-party notices

This file records notices required by dependencies whose licenses are not in
the default allowlist, or whose package metadata does not state the license
that their shipped license file grants. It is checked by
`scripts/tree-security-release-checks.mjs`.

## @sesamecare-oss/redlock

The installed package `@sesamecare-oss/redlock@1.4.0` declares
`"license": "UNLICENSED"` in `package.json`, but the published package also
ships `LICENSE.md` containing the MIT license below. The shipped license file
is the grant; the metadata field is a packaging error. This notice is the
required attribution.

```
The MIT License (MIT)

Copyright (c) 2015 Mike Marcacci

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

`redlock` itself (the upstream package) is MIT-licensed.

## sharp / libvips

The optional native image packages `@img/sharp-libvips-*` are licensed under
`LGPL-3.0-or-later`; `@img/sharp-wasm32` combines
`Apache-2.0 AND LGPL-3.0-or-later AND MIT`. They are used as dynamically
loaded native libraries by `sharp`. The LGPL license text and corresponding
source are available from the libvips and sharp distributions.

The release owner recorded an explicit accepted-risk decision for these
packages on 2026-12-09 (`approvedBy: "product owner"`,
`approvedAt: "2026-12-09"` in `scripts/security-license-allowlist.json`).
Legal follow-up remains open. An unresolved `legal-pending` exception is
blocking for the dependency gate; this accepted-risk entry is reported in
every release-check run and does not claim legal clearance.

## valid-url

The installed package `valid-url@1.0.9` has no `license` field in its
`package.json`, but ships `LICENSE` with the MIT license below. The shipped
license file is the grant. This notice is the required attribution.

```
Copyright (c) 2013 Odysseas Tsatalos and oDesk Corporation

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## PDFium / @hyzyla/pdfium

The PDF viewer ships the pinned `@hyzyla/pdfium@3.0.1` WebAssembly engine
(pdfium-lib `8046d`, PDFium `chromium/8046`). The wrapper is MIT-licensed;
PDFium and its statically linked native components are distributed under the
licenses recorded in the vendored notice files.

The full texts ship with the engine package at:

- `packages/pdfium-wasm/vendor/pdfium/LICENSE.md`
- `packages/pdfium-wasm/vendor/pdfium/THIRD_PARTY_NOTICES.md`
- `packages/pdfium-wasm/vendor/pdfium/provenance.json`

`npm run app:build` copies those files into the built SPA under
`pdfium-notices/` so the deployed viewer carries the same notices as the npm
package. The engine is pinned by artifact hashes and reviewed in
`docs/security/PDFIUM-BUILD-EXCEPTION.md`.
