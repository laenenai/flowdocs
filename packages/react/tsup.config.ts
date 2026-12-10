import {readFile, writeFile} from 'node:fs/promises';
import {defineConfig} from 'tsup';

const cssBanner = 'import "./index.css";\n';
const externalCssImport = 'import "flowdoc-pdf/styles.css";\n';
const cssSourceMapComment = '/*# sourceMappingURL=index.css.map */';

export default defineConfig({
  async onSuccess() {
    const entryUrl = new URL('./dist/index.js', import.meta.url);
    const cssUrl = new URL('./dist/index.css', import.meta.url);
    const [source, styles, viewerStyles] = await Promise.all([
      readFile(entryUrl, 'utf8'),
      readFile(cssUrl, 'utf8'),
      readFile(new URL('../pdf-viewer/dist/index.css', import.meta.url), 'utf8'),
    ]);
    const bundledSource = source.replace(externalCssImport, '');
    if (!bundledSource.startsWith(cssBanner)) {
      await writeFile(entryUrl, cssBanner + bundledSource);
    } else if (bundledSource !== source) {
      await writeFile(entryUrl, bundledSource);
    }
    await writeFile(
      cssUrl,
      styles.replace(
        cssSourceMapComment,
        `${viewerStyles.replace(cssSourceMapComment, '')}\n${cssSourceMapComment}`,
      ),
    );
  },
  clean: true,
  dts: true,
  entry: {
    index: 'src/index.ts',
  },
  external: ['react', 'react-dom'],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
