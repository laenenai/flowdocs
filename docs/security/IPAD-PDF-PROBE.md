# Physical iPad / iOS PDF probe

**Status: R5 deferred for the desktop-first release by product-owner sign-off
on 2026-12-10. This is not a pass; no iPad/iOS device support has been
verified.** The signed deferral is
[`signoffs/2026-12-10-r5-deferral.md`](signoffs/2026-12-10-r5-deferral.md).
Run this kit before any iPad release or support announcement. Desktop Playwright
Chromium and WebKit smoke tests only validate the kit; desktop WebKit is not a
substitute for physical-device Safari evidence.

The kit exercises the real PDFium facade and vendored engine against
`apps/flowdoc-app/web/public/showcase.pdf`. It does not mock PDF opening,
rendering, text extraction, worker lifetime, or worker-to-page bitmap transfer.

## Device and Safari requirements

Use a physical iPad running **iPadOS 16.4 or later**. An iPhone running **iOS
16.4 or later** can run the same diagnostic, but it does not replace the iPad
sign-off. Use the built-in, current Safari for that OS release, with JavaScript
enabled. Safari 16.4 introduced the required Offscreen Canvas 2D support,
including `transferToImageBitmap`; the probe still tests every required API at
runtime rather than inferring support from the version.

Other iOS browsers may be checked separately but are not the required Safari
sign-off browser. Record the model and exact OS version, and update the device
before testing. The Safari version is normally the Safari release bundled with
that iOS/iPadOS version (for example, “Safari bundled with iPadOS 18.7.2”).

On current iOS/iPadOS releases, JavaScript is under **Settings → Apps → Safari →
Advanced → JavaScript**; on older releases use **Settings → Safari → Advanced →
JavaScript**. Disable a content blocker for this test origin if it prevents
workers, WebAssembly, or local network access. Private Browsing is not required
and can add clipboard/storage restrictions, so use a normal Safari tab.

## Files and prerequisites

- `scripts/ipad-probe/index.html` — seven-check page and copyable JSON report.
- `scripts/ipad-probe/probe-worker.mjs` — real module worker. The main thread
  fetches the engine WASM, facade WASM, and sample PDF over the same origin and
  transfers their bytes into the worker; the worker performs no fetches.
- `scripts/ipad-probe/serve.mjs` — dependency-free Node.js static server,
  listening on `0.0.0.0:8099`, with no COOP/COEP and caching disabled.
- Built facade files in `packages/pdfium-wasm/pkg/` and the vendored engine in
  `packages/pdfium-wasm/vendor/pdfium/` must exist. Build/fetch them using the
  repository's normal PDF setup (`mise run pdf:build`) if needed.
- The host and device must be on the same trusted LAN, without guest-client
  isolation blocking the host's TCP port.

## Serve on the LAN

From the repository root on the host computer:

```sh
node scripts/ipad-probe/serve.mjs
```

Use another port if 8099 is occupied:

```sh
node scripts/ipad-probe/serve.mjs --port=8100
```

The command prints Local and LAN URLs, for example:

```text
Local: http://127.0.0.1:8099/scripts/ipad-probe/index.html
LAN: http://192.168.1.20:8099/scripts/ipad-probe/index.html
```

Use the printed **LAN** URL on the device, not `127.0.0.1` or `localhost`. If
macOS asks whether Node may accept incoming connections, allow it on the trusted
network only. If the page does not load, verify Wi-Fi client isolation and the
host firewall before changing the probe. Leave this terminal running until the
report has been collected, then stop the server with **Ctrl-C**.

This server deliberately uses plain HTTP. A LAN HTTP origin is normally not a
secure context, so the asynchronous Clipboard API can be absent or
`navigator.clipboard.readText()` can be denied. That is why the probe also uses
a real textarea selection and `document.execCommand('copy')` from a tap.

## Make the sample available to the iOS picker

Rendering uses the host-served sample automatically. The separate picker check
requires a PDF in the device's Files app. Before starting, AirDrop the host's
`apps/flowdoc-app/web/public/showcase.pdf` to the iPad and save it in **Files**,
or make the same synthetic sample available through an approved test file
share. Do not substitute a customer document.

## Optional developer console

A console is not needed for a passing run, but enable it before troubleshooting
a failure:

1. On the device, under **Settings → Apps → Safari → Advanced** (or **Settings →
   Safari → Advanced** on older releases), enable **Web Inspector**.
2. Connect the iPad to the Mac by USB and unlock/trust both devices. Safari can
   also offer an already paired device over the local network.
3. In macOS Safari, open **Safari → Settings → Advanced** and enable the
   developer/Develop menu option shown by that macOS release.
4. With the probe page foregrounded on the iPad, use macOS Safari **Develop →
   [iPad name] → [probe page]**. Preserve Console errors and the failing check's
   exact detail in the report. Do not change code to turn a device failure into
   a pass during evidence collection.

## Exact device procedure

1. Stop other heavy PDF/browser work, keep the device awake and unlocked, and
   open the printed LAN URL in Safari.
2. Wait for the automatic checks to settle. Initially, **Text copy** and **File
   picker** remain PENDING until their required user gestures. Confirm that the
   rendered first page is visibly non-blank as well as checking the reported
   ink count.
3. Tap **Select PDF text and copy**. The expected textarea path selects all
   `text_page(0)` text and invokes `document.execCommand('copy')`. Wait for the
   row to report PASS or FAIL. For an additional manual confirmation, paste
   into a blank note and compare with the displayed text; clipboard readback is
   recorded only where Safari permits it.
4. Tap **Choose File**, select `showcase.pdf` in Files, and wait for the picker
   row. PASS must include the picked file name and positive byte size. Merely
   cancelling the picker is not a completed check.
5. Review the optional kill-switch row. If `/bff/config` is present, its boolean
   `pdfEnabled` value is displayed. If the endpoint returns 404 on this
   standalone server, `N/A` is a valid PASS, not a missing test.
6. Require **all seven checks PASS, zero FAIL, and zero PENDING**. The module
   worker, canvas/bitmap, real render, text copy, picker, and fresh-worker
   re-open rows must all be green. Any N/A text must be limited to the optional
   kill-switch endpoint or permitted clipboard readback detail.
7. Tap **Copy JSON report** and save/share the JSON with the evidence record.
   If Clipboard API access is denied, the button uses textarea selection plus
   `execCommand('copy')`; if both fail, select the report manually. Ensure the
   saved JSON says `awaiting a physical device run` before sign-off is applied.
8. Complete the sign-off block below and attach the JSON plus any console
   evidence. Then stop the host server. R5 stays open until this completed
   physical-device evidence is reviewed and signed by the release owner.

## Expected PASS output

The page's overall line must read `7 check(s) PASS; 0 pending` (timings, worker
IDs, dimensions, and clipboard permission details vary):

| Check | Expected result |
| --- | --- |
| Module worker construction + termination | PASS — the facade-importing module worker posted `ready` and terminated. |
| OffscreenCanvas + `createImageBitmap` | PASS — a real 8×8 bitmap was created and closed. |
| Real PDF open/render + transfer | PASS — `showcase.pdf` opened; page 1 rendered in the worker; the transferred `ImageBitmap` drew to the visible canvas; worker and main-thread ink counts are non-zero. |
| Text selection + copy | PASS — reports `textarea selection + document.execCommand('copy')` and the actual clipboard-readback outcome. |
| PDF file picker | PASS — reports `showcase.pdf` (or the chosen synthetic test PDF), positive size, and MIME/name detection. |
| Close/terminate + fresh-worker re-open | PASS — both documents closed; the next worker was a distinct fresh instance and rendered non-blank output. |
| Optional kill switch | PASS with `pdfEnabled=true/false` when configured, otherwise PASS with `N/A` for an absent endpoint. |

The report summary must contain:

```json
{"passed": 7, "failed": 0, "pending": 0}
```

This PASS is only a device-run result when the steps above were performed on
the identified physical device. It is not an overall production-readiness or
release-gate GO claim.

## Failure interpretation

| Failure | Meaning and evidence to collect |
| --- | --- |
| Module worker | Module workers could not load the worker or facade imports. Check Web Inspector for unsupported syntax, MIME/import failures, missing built artifacts, or network loading errors. A failure here blocks the real worker path. |
| OffscreenCanvas / ImageBitmap | Required canvas/bitmap APIs are absent or failed. Check the exact OS/Safari version; releases before 16.4 do not meet the baseline. A constructor-only pass must not be accepted: the check has to create and close a bitmap. |
| Real PDF render | The real facade/engine could not be fetched, instantiated, open the sample, extract text, render, transfer, or draw non-blank output. Read the detailed error and note which timing stages were returned. Check missing artifacts, HTTP errors, WASM crashes, and canvas transfer failures; do not replace the engine with a fixture or mock. |
| Text selection + copy | Selection was not applied, `execCommand('copy')` returned false, or available clipboard readback did not match. Repeat once using a deliberate tap without changing browser settings; preserve the reported path. Clipboard **read permission denied** alone is tolerated when the copy command succeeds, but a readback mismatch is a failure. Record the manual paste result. |
| File picker | No non-empty PDF was returned or the accept contract was wrong. Report the exact name/size/MIME. Cancel leaves PENDING rather than proving the picker path. |
| Fresh-worker re-open | Close/termination was not observed or the second real worker could not open/render the sample. Treat this as a possible worker-lifetime, engine-state, or device-memory blocker, not a cosmetic failure. Keep Console crash/error output. |
| Kill switch | A configured endpoint answered malformed JSON, omitted a boolean `pdfEnabled`, or timed out. A normal standalone-server 404 is expected N/A. If `pdfEnabled=false`, keep the host application's PDF UI disabled; this standalone page only reports the flag and does not mount the host UI. |
| Safari tab reloads/disappears | Preserve the last copied report, device Console output, exact reproduction timing, available memory/thermal conditions, and OS build. Do not infer a pass from an earlier partial report. |

For any unresolved FAIL, mark the sign-off result **FAIL** or **BLOCKED**, not
“PASS with issues,” and leave R5 open.

## Security notes

- **Use synthetic test PDFs only. Never use customer, confidential,
  regulated, or production documents.** The bundled showcase is the only PDF
  needed for this run.
- The picker reads file metadata and does not upload the selected file. The
  automatic sample render fetches only the host's bundled sample.
- The server binds to every interface and can serve non-hidden repository files
  to anyone who can reach that LAN port. It rejects traversal and dotfiles but
  has neither authentication nor TLS. Use a trusted/isolated LAN, never expose
  or port-forward it, and stop it immediately after the run.
- The report can include user agent, platform, selected test filename, and
  configuration state. Review it before sharing; do not add secrets or personal
  document contents.
- COOP/COEP are intentionally absent and HTTP caching is disabled. Do not reuse
  this diagnostic server as production hosting.

## Physical-device sign-off

Do not sign until all seven checks PASS and the JSON report has been attached.
A signed physical-device result changes only the R5 device-evidence decision; it
is not a global GO approval.

```text
Device model (marketing name + model number): ______________________________
iOS/iPadOS version and build:                 ______________________________
Safari version (or Safari bundled with OS):   ______________________________
Probe page URL / host used:                   ______________________________
Result (PASS only with 7 PASS, 0 FAIL, 0 PENDING; otherwise FAIL/BLOCKED): ______
Copy path used and manual paste result:      ______________________________
Picked test PDF filename and size:           ______________________________
Kill-switch pdfEnabled value (or N/A):       ______________________________
JSON report / console evidence location:     ______________________________
Failure details and follow-up issue(s):      ______________________________
Tester name:                                 ______________________________
Tester signature:                            ______________________________
Date (YYYY-MM-DD):                           ______________________________
Release-owner review / signature / date:     ______________________________
```

Until this block contains real device evidence and a review signature:
**awaiting a physical device run; device support is not verified.**

## Desktop kit smoke test (not device sign-off)

With the real PDFium artifacts present, keep the display awake and run:

```sh
node --test scripts/ipad-probe/serve.test.mjs
caffeinate -dimsu node scripts/ipad-probe/smoke.mjs
```

The smoke command starts the local server, runs Chromium and then WebKit,
performs the copy and picker gestures, and asserts seven PASS results with no
uncaught page errors in each engine. Its generated evidence is written to the
gitignored `reports/ipad-probe/smoke.json`. Physical-device JSON can be saved in
the same ignored directory for attachment to the release evidence.
