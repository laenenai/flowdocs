# R6 exception: pinned prebuilt PDFium engine

- **Decision status:** **Approved in session by the repository owner on
  2026-12-10; formal named CISO signature pending.** R6 is not closed until the
  signature block records the signer and release commit. Session record:
  [docs/security/signoffs/2026-12-10-r2-r6.md](signoffs/2026-12-10-r2-r6.md).
- **Requested:** 2026-12-10
- **Scope:** production use of only the engine identity pinned below, behind the
  existing PDF worker and release controls.
- **Related:** [PDF WASM threat model](PDF_WASM_THREAT_MODEL.md),
  [engine selection decision](../decisions/2026-12-09-pdfium-wasm-build.md),
  `scripts/pdfium/assert-security-build.mjs`.

This is a request to accept an evidence limitation, not a claim that the
prebuilt engine is reproducible or that its compiled GN arguments can be read
from the WASM. Production enablement remains blocked until the signature below
is recorded and every other release-gate condition is satisfied.

## 1. Exact engine and supply-chain identity

| Item | Reviewed pin |
| --- | --- |
| npm package | `@hyzyla/pdfium@3.0.1` |
| npm tarball | `https://registry.npmjs.org/@hyzyla/pdfium/-/pdfium-3.0.1.tgz` |
| npm tarball `integrity` | `sha512-/SyNGvZh/XVIKRrKtLpAzowo8nLKWXRz3bQ2yJxoHrYsvhkIuW1q2MlmvMqekMtfy7+eAHp5gOHlp2xwGj9niQ==` |
| npm tarball SHA-256 | `39bb49c299b7e89bebb9d1614ca2353f8d8772542d87ca6dd5ad8e3bb1ddfeca` |
| Upstream builder/release | `paulocoutinhox/pdfium-lib`, release `8046d` |
| PDFium source revision label | `chromium/8046` (a branch label, not an immutable source commit) |
| Upstream release asset | `https://github.com/paulocoutinhox/pdfium-lib/releases/download/8046d/wasm.zip` |
| Upstream `wasm.zip` SHA-256 | `062d10055de90a01120acf307ce16e0022021a32203f4aeae4877750f9a08427` |
| WASM inside that asset | `release/node/pdfium.esm.wasm`, SHA-256 `beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c` |
| Vendored `pdfium.wasm` | SHA-256 `beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c` |
| Vendored `pdfium.mjs` | npm `package/dist/index.esm.js`, SHA-256 `de147635311eaf58ed0a3047cc0a68d950855fd83062c263f8712493505b2ca6` |
| Reviewed build recipe commit | `f2bed3c8bd49569a6b5c2a0df3a1ae0def3d8871` |
| Engine toolchain descriptor | Emscripten 6.0.0; V8 and XFA disabled |

The vendored WASM is byte-identical to `release/node/pdfium.esm.wasm` in the
pinned `wasm.zip`. The npm wrapper's `pdfium.mjs` is a separate wrapper/bundle
and is therefore pinned independently; it is not claimed to be byte-identical
to pdfium-lib's `pdfium.esm.js`.

The assertion reviews these immutable recipe files at the commit above:

- `modules/common.py` — SHA-256 `2ab347aabb4e57fbf95dfc2af53e4953eb8e2cfc55648d7bde513e819940b3b6`;
- `modules/wasm.py` — SHA-256 `4d27f2f35474b00ea0aa7e76a7c6bf1a4ab67cadc40534f4fc61c5f6ed5293f7`;
- `.github/workflows/wasm.yml` — SHA-256 `cc937fcbc33440da2becf2b5a98978a85b22caf55a1315870a79b6341d5ad5cf`;
- `extras/wasm/utils/custom.cpp` — SHA-256 `8dfdb469c81c188c5cf3c21fc69aa44d3645720b6e34847cc7763fae79e8aa6c`.

Their recipe defaults and emits `pdf_enable_v8=false` and
`pdf_enable_xfa=false`, the release workflow selects the WASM build path, and
initialization sets a null V8 isolate/embedder slot. These reviewed source
facts do not prove what a separately produced binary contains.

The npm registry name/version/tarball/integrity subset is vendored at
`scripts/pdfium/npm-registry-metadata.json`. The assertion reads that local
snapshot and `packages/pdfium-wasm/vendor/pdfium/provenance.json`; it never
contacts the npm registry to establish tarball integrity. It downloads and
hashes the exact upstream `wasm.zip`, then fetches the four recipe files; those
steps require access to their immutable GitHub URLs unless responses are
injected by the hermetic test caller.

## 2. What a reproducible-build attestation would require

A reproducible path would need all of the following, rather than only a binary
hash and a recipe review:

1. **Immutable source checkout:** resolve and record the exact PDFium commit
   represented by the `chromium/8046` label, plus the complete `DEPS`/gclient
   dependency graph and every dependency revision.
2. **Pinned checkout tools:** record depot_tools, gclient, Python, GN, and Ninja
   versions and their hashes; sync exactly the recorded sources without
   floating refs.
3. **Complete GN arguments:** preserve the full GN argument file and target,
   including `pdf_enable_v8=false`, `pdf_enable_xfa=false`, CPU/OS/runtime
   choices, symbol settings, and every wrapper patch or custom source file.
4. **Pinned compiler/toolchain:** use Emscripten 6.0.0 with exact emsdk,
   LLVM/clang, sysroot, libc/libc++, compiler-rt, binaryen, and supporting tool
   versions and hashes. Record the CI/build image and environment.
5. **Deterministic construction:** eliminate or normalize timestamps, random
   inputs, absolute paths, archive ordering, locale/timezone differences, and
   host-dependent tool discovery. Record environment normalization and any
   `SOURCE_DATE_EPOCH`/path-remapping settings actually used.
6. **Independent comparison:** build twice from clean checkouts, preferably on
   independent build hosts, then compare the WASM, JS glue, and release archive
   byte-for-byte against the published SHA-256 values. Publish logs and hashes.

Meeting only item 6 for one host would demonstrate repeatability there, not
independent reproducibility. Conversely, matching all source inputs without a
published comparison would still leave the released binary unattested.

## 3. Why the prebuilt path was chosen

The spike evaluated the prebuilt package first as planned. Version 3.0.1 met
the render and text API requirements, supports module workers, has no runtime
npm dependencies, and provides a self-contained ESM wrapper plus a separate
WASM binary. That allowed the integration and security controls to be tested
against a real PDFium engine immediately.

A self-build requires a multi-gigabyte PDFium/depot_tools checkout and a long
GN/Ninja build. It also does not remove the JavaScript bridge: an
Emscripten-targeted static library cannot be linked into the project's
`wasm32-unknown-unknown` Rust crate, so the Emscripten module must still be
driven at runtime. The self-build fallback remains recorded in the engine
selection decision and is required if reproducibility becomes mandatory.

## 4. Compensating controls

- **Fail-closed package and binary identity:** the fetcher refuses a changed
  tarball or extracted artifact. CI checks the vendored registry SRI, tarball
  SHA-256, upstream release/asset identity, exact recipe commit/files, and both
  shipped artifact hashes. A mismatch fails the assertion.
- **Reduced active-content surface:** CI checks the reviewed V8/XFA-disabled
  recipe and null V8 initialization. The facade uses memory-only document
  loading and rejects form-fill, XFA, JavaScript-action, and external-stream
  entry points. Browser probes observe active-content side effects.
- **Licenses and notices:** the MIT wrapper, PDFium BSD-3-Clause/Apache-2.0
  notices, and statically linked third-party license texts ship in
  `packages/pdfium-wasm/vendor/pdfium/LICENSE.md` and
  `THIRD_PARTY_NOTICES.md`. `npm run app:build` copies the same files into the
  built SPA under `pdfium-notices/`, and the root `THIRD_PARTY_NOTICES.md`
  points to them.
- **Dependency review:** `mise exec -- npm run security:check` runs the npm,
  manifest/license, `cargo audit`, and `cargo deny check` gates. The SBOM records
  the wrapper, engine build identity, shipped wrapper/WASM hashes, and the
  vendor notices that enumerate its native components.
- **Containment:** each open viewer uses a dedicated same-origin worker with no
  DOM, storage, or general network access; worker CSP sets `connect-src 'none'`.
  The engine receives bytes transferred from the main thread after a hash check.
  There is no cross-document worker reuse and no server-side PDFium rendering.
- **Resource/deadline containment:** bounded preflight and page limits precede
  the engine; the worker has a 400 MB desktop ceiling and request watchdogs.
  Panic, OOM, close, or a missed deadline terminates and replaces the worker
  rather than reusing potentially corrupted state.
- **Release containment:** both PDF feature flags remain false until the release
  record is GO. This document alone does not enable the feature.

## 5. Residual risk accepted by the signature

The reviewed upstream release asset, its build host, the npm packaging path, or
an upstream dependency could already have been compromised when the pins were
recorded. Hashes and SRI make later substitution detectable; they do not make
the originally pinned bytes trustworthy, benign, reproducible, or consistent
with the reviewed recipe. A malicious or defective WASM could misrender or
misextract documents, expose PDF-derived data through its allowed worker
messages, consume CPU/memory, or attempt to exploit a WebAssembly/browser
vulnerability. Recipe review cannot detect every such change, and no binary GN
introspection or independent rebuild has been performed.

The risk also includes the current branch-level PDFium source label: it does
not provide an immutable source commit from which to rebuild the exact binary.
This exception must be reviewed again for any engine/package/hash/recipe change,
any expansion of worker privileges or active-content APIs, any server-side
PDFium use, or credible evidence of upstream build compromise.

## 6. Blast radius

In the intended containment case, the affected principal is the user viewing an
attacker-influenced or maliciously processed PDF. Impact is limited to that
viewer's PDF-derived plaintext and rendered/text output, worker availability,
and browser resources; one worker is not shared across documents. No PDFium
process runs on a shared server, and the worker has no direct DOM, storage, or
network channel. Identifier-only audit/log rules remain in force.

If malicious WASM exploits a browser engine or sandbox vulnerability, the
containment assumptions above may fail and impact can extend to the user's
browser profile, origin-accessible data, or host. Worker isolation and browser
sandboxing reduce but do not eliminate that higher-impact case; the acceptance
below explicitly includes it. It does not accept disabling CSP, adding worker
network/storage access, weakening resource limits, or broadening PDFium's host
API surface.

## 7. Verification

From the repository root, with the pinned artifacts already fetched:

```bash
node scripts/pdfium/assert-security-build.mjs
```

Expected output:

```text
PDFIUM PREBUILT ENGINE ATTESTATION
PASS package @hyzyla/pdfium@3.0.1
PASS tarball.integrity sha512-/SyNGvZh/XVIKRrKtLpAzowo8nLKWXRz3bQ2yJxoHrYsvhkIuW1q2MlmvMqekMtfy7+eAHp5gOHlp2xwGj9niQ==; sha256:39bb49c299b7e89bebb9d1614ca2353f8d8772542d87ca6dd5ad8e3bb1ddfeca
PASS upstream.asset 8046d/wasm.zip sha256:062d10055de90a01120acf307ce16e0022021a32203f4aeae4877750f9a08427 (chromium/8046)
PASS recipe.commit f2bed3c8bd49569a6b5c2a0df3a1ae0def3d8871 (4 files; V8/XFA disabled)
PASS artifact.pdfium.mjs sha256:de147635311eaf58ed0a3047cc0a68d950855fd83062c263f8712493505b2ca6
PASS artifact.pdfium.wasm sha256:beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c
PASS facade memory-only; no form/JS-action/XFA entry points
RESULT PASS
residual: recipe+hash attestation does not prove binary GN args or reproducibility
```

The fail-closed and evidence-format tests run with:

```bash
node --test scripts/pdfium/assert-security-build.test.mjs
```

Expected summary: **6 tests, 6 passed, 0 failed**. A failing item prints
`FAIL` and `RESULT FAIL`, and the assertion exits non-zero.

## 8. Exact CISO acceptance text

The CISO signs the following statement without changing its scope. A name alone,
a ticket approval, or approval of a different engine hash is not a signature.
After signing, the release owner must attach or link the signed record and move
R6 from **awaiting signature** to **accepted**; this signature does not close
any other blocker.

> **R6 — PREBUILT PDFIUM ENGINE RISK ACCEPTANCE**
>
> I have reviewed `docs/security/PDFIUM-BUILD-EXCEPTION.md`, the exact pins it
> records, and the verification evidence. I accept the residual supply-chain
> risk of using the pinned prebuilt `@hyzyla/pdfium@3.0.1` /
> pdfium-lib `8046d` engine without reproducible-build attestation or binary GN
> introspection. I understand that a compromised upstream release, packaging
> path, dependency, or build host may not be detected because all reviewed
> hashes can pin already-compromised bytes. I accept the documented blast
> radius, including the possibility that a browser sandbox escape defeats the
> worker containment, for the release/commit identified below. This acceptance
> is conditional on every compensating control remaining enabled, both PDF
> feature flags remaining disabled until all other production gates are GO, and
> renewed review upon any change or trigger listed in the exception. This
> acceptance applies only to these exact npm, upstream asset, recipe, and
> artifact identities and does not certify that the engine is reproducible or
> free of vulnerabilities.
>
> **CISO name:** ______________________________________________
>
> **CISO signature:** __________________________________________
>
> **Date (UTC):** ______________________________________________
>
> **Release / commit accepted:** _________________________________
>
> **Signed-record location:** ___________________________________

**Current state: awaiting signature.**
