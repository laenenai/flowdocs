import {defineConfig} from 'tsup';

export default defineConfig({
  // tsup extracts the CSS import into dist/index.css but drops the import from
  // the ESM output. Re-add it as a banner so consumers that import the package
  // (including the Vite sandbox) get the styles without a second import.
  banner: {js: 'import "./index.css";'},
  clean: true,
  dts: true,
  entry: ['src/index.ts'],
  external: [
    'react',
    /^@codemirror\//,
    /^@lezer\//,
    /^@valtown\//,
  ],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
