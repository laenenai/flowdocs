import {cp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {defineConfig} from 'tsup';

const cssBanner = 'import "./index.css";\n';

const ENGINE_ASSETS = [
  ['../pdfium-wasm/vendor/pdfium/pdfium.wasm', 'pdfium.wasm'],
  ['../pdfium-wasm/pkg/pdfium_wasm_bg.wasm', 'pdfium_wasm_bg.wasm'],
  ['../pdfium-wasm/vendor/pdfium/LICENSE.md', 'LICENSE.md'],
  ['../pdfium-wasm/vendor/pdfium/THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
  ['../pdfium-wasm/vendor/pdfium/provenance.json', 'provenance.json'],
] as const;

async function copyEngineAssets() {
  const engineDir = new URL('./dist/engine/', import.meta.url);
  await mkdir(engineDir, {recursive: true});
  for (const [from, to] of ENGINE_ASSETS) {
    await cp(new URL(from, import.meta.url), new URL(to, engineDir));
  }
}

export default defineConfig({
  async onSuccess() {
    const entryUrl = new URL('./dist/index.js', import.meta.url);
    const source = await readFile(entryUrl, 'utf8');
    if (!source.startsWith(cssBanner)) {
      await writeFile(entryUrl, cssBanner + source);
    }
    await copyEngineAssets();
  },
  clean: true,
  dts: true,
  entry: {
    index: 'src/index.ts',
    core: 'src/core.ts',
    provider: 'src/PdfProvider.tsx',
    pdfium: 'src/pdfium/index.ts',
    pdfWorker: 'src/pdfium/worker/pdfWorker.ts',
    pdfWorkerRenderer: 'src/pdfium/worker/workerRenderer.ts',
  },
  external: ['react', 'react-dom'],
  // The worker must be directly executable as a browser module worker.
  noExternal: ['pdfium-wasm', 'pako'],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
