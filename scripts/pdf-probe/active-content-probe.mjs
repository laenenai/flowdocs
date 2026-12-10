// Dedicated worker for the real-browser active-content proof. The engine is
// the same pinned PDFium WASM used by the facade. The wrappers only record XFA
// and action entry points; they always invoke the original engine exports.
import {loadPdfium} from '/packages/pdfium-wasm/js/index.mjs';
import {PDFiumLibrary} from '/packages/pdfium-wasm/vendor/pdfium/pdfium.mjs';

const FIXTURE_NAMES = new Set([
  'javascript.pdf',
  'launch.pdf',
  'uri.pdf',
  'embedded-file.pdf',
  'xfa.pdf',
  'submit-form.pdf',
  'uri-openaction.pdf',
  'xfa-only.pdf',
]);
const XFA_ENTRY_POINTS = [
  '_FPDF_LoadXFA',
  '_FPDF_GetXFAPacketCount',
  '_FPDF_GetXFAPacketName',
  '_FPDF_GetXFAPacketContent',
  '_FPDFDOC_InitFormFillEnvironment',
  '_FORM_DoDocumentJSAction',
  '_FORM_DoDocumentOpenAction',
  '_FORM_DoDocumentAAction',
  '_FORM_DoPageAAction',
];
const xfaEntryPointCalls = [];

globalThis.__pdfActiveSentinel = 0;
globalThis.__pdfActiveContentExecuted = 0;
globalThis.__pdfXfaScriptExecuted = 0;

main().catch((error) => {
  postMessage({
    ok: false,
    error: {
      name: error?.name,
      code: error?.code,
      message: error?.message ?? String(error),
      stack: error?.stack,
    },
    xfaEntryPointCalls,
    workerSentinels: sentinels(),
  });
});

async function main() {
  const fixture = new URL(self.location.href).searchParams.get('fixture');
  if (!FIXTURE_NAMES.has(fixture)) throw new Error(`unknown active-content fixture: ${fixture}`);
  const fixtureUrl = `/packages/pdfium-wasm/test-fixtures/security/${fixture}`;
  const response = await fetch(fixtureUrl);
  if (!response.ok) throw new Error(`fixture ${fixture} returned HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());

  const facade = await loadPdfium({
    moduleLoader: async () => ({
      PDFiumLibrary: {
        init: async (options) => {
          const library = await PDFiumLibrary.init(options);
          for (const name of XFA_ENTRY_POINTS) {
            const original = library.module[name];
            if (typeof original !== 'function') {
              throw new Error(`required XFA/action export ${name} is not instrumentable`);
            }
            library.module[name] = function (...args) {
              xfaEntryPointCalls.push(name);
              return original.apply(this, args);
            };
          }
          return library;
        },
      },
    }),
  });

  const doc = facade.open_document(bytes);
  let result;
  try {
    const pageCount = doc.page_count();
    const info = doc.page_info(0);
    const rgba = doc.render_tile(0, info.crop_box, 0.25, 0);
    doc.text_page(0);
    let nonWhitePixels = 0;
    for (let index = 0; index < rgba.length; index += 4) {
      if (rgba[index] < 250 || rgba[index + 1] < 250 || rgba[index + 2] < 250) nonWhitePixels++;
    }
    const outcome = fixture === 'xfa-only.pdf' && nonWhitePixels === 0
      ? 'blank-static-page'
      : 'rendered-static-page';
    result = {
      ok: true,
      fixture,
      outcome,
      pageCount,
      widthPt: info.width_pt,
      heightPt: info.height_pt,
      renderedBytes: rgba.length,
      nonWhitePixels,
      xfaEntryPointCalls,
      workerSentinels: sentinels(),
      userAgent: navigator.userAgent,
    };
  } finally {
    doc.free();
  }
  postMessage(result);
}

function sentinels() {
  return {
    active: globalThis.__pdfActiveSentinel,
    activeContent: globalThis.__pdfActiveContentExecuted,
    xfaScript: globalThis.__pdfXfaScriptExecuted,
  };
}
