import {readFile, writeFile} from 'node:fs/promises';
import {defineConfig} from 'tsup';

const cssBanner = 'import "./index.css";\n';

export default defineConfig({
  // tsup extracts the CSS import into dist/index.css but drops the import from
  // the ESM output. Re-add it only to the main entry: a global banner would
  // make the engine worker import DOM-dependent CSS runtime code.
  async onSuccess() {
    const entryUrl = new URL('./dist/index.js', import.meta.url);
    const source = await readFile(entryUrl, 'utf8');
    if (!source.startsWith(cssBanner)) {
      await writeFile(entryUrl, cssBanner + source);
    }
  },
  clean: true,
  dts: true,
  entry: {
    index: 'src/index.ts',
    pdfWorker: 'src/pdf/worker/pdfWorker.ts',
    pdfWorkerRenderer: 'src/pdf/worker/workerRenderer.ts',
  },
  external: ['react', 'react-dom'],
  // The engine worker must be directly executable in a browser module worker;
  // leaving workspace/bare dependencies would require each host to rebundle it.
  noExternal: ['pdfium-wasm', 'pako'],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
