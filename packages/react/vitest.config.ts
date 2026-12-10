import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vitest/config';

const source = (path: string) =>
  fileURLToPath(new URL(`../pdf-viewer/src/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {find: /^flowdoc-pdf\/styles\.css$/, replacement: source('viewer.css')},
      {find: /^flowdoc-pdf\/provider$/, replacement: source('PdfProvider.tsx')},
      {find: /^flowdoc-pdf\/pdfium$/, replacement: source('pdfium/index.ts')},
      {find: /^flowdoc-pdf\/core$/, replacement: source('core.ts')},
      {find: /^flowdoc-pdf$/, replacement: source('core.ts')},
    ],
  },
});
