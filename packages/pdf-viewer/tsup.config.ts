import {readFile, writeFile} from 'node:fs/promises';
import {defineConfig} from 'tsup';

const cssBanner = 'import "./index.css";\n';

export default defineConfig({
  // tsup extracts the CSS import and drops it from the ESM output. Re-add it
  // only to the main viewer entry, never to the CSS-free `core` entry.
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
    core: 'src/core.ts',
  },
  external: ['react', 'react-dom'],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
