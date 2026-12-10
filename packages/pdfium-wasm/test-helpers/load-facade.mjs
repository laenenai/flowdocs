// Loads the FlowDoc PDF facade for Node tests: instantiates the wasm-pack
// build in pkg/ and registers the pinned PDFium engine (js/pdfium-glue.mjs)
// with it. Memoized per process, so all tests in a file share one engine.
//
// Requires the artifacts produced by:
//   node scripts/pdfium/fetch-pdfium.mjs    (vendored engine, hash-verified)
//   npm run build -w pdfium-wasm            (wasm-pack output in pkg/)
import {access, readFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

let facadePromise;

export async function loadFacade() {
  facadePromise ??= createFacade();
  return facadePromise;
}

async function assertArtifacts() {
  const required = [
    '../pkg/pdfium_wasm.js',
    '../pkg/pdfium_wasm_bg.wasm',
    '../vendor/pdfium/pdfium.mjs',
    '../vendor/pdfium/pdfium.wasm',
  ];
  const missing = [];
  for (const path of required) {
    try {
      await access(fileURLToPath(new URL(path, import.meta.url)));
    } catch {
      missing.push(path);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      [
        'the PDF facade is missing build artifacts:',
        ...missing.map((path) => `  - ${path}`),
        'create them with:',
        '  node scripts/pdfium/fetch-pdfium.mjs',
        '  npm run build -w pdfium-wasm',
      ].join('\n'),
    );
  }
}

async function createFacade() {
  await assertArtifacts();
  const facade = await import('../pkg/pdfium_wasm.js');
  await facade.default({
    module_or_path: readFileSync(new URL('../pkg/pdfium_wasm_bg.wasm', import.meta.url)),
  });
  const {loadPdfium} = await import('../js/pdfium-glue.mjs');
  const wasmBinary = await readFile(new URL('../vendor/pdfium/pdfium.wasm', import.meta.url));
  facade.init_engine(await loadPdfium({wasmBinary}));
  return facade;
}
