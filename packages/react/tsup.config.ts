import {readFile, writeFile} from 'node:fs/promises';
import {defineConfig} from 'tsup';

const cssBanner = 'import "./index.css";\n';
const externalCssImportPattern =
  /^[\t ]*import\s*["']flowdoc-pdf\/styles\.css["'][\t ]*;?[\t ]*(?:\r?\n|$)/gm;
const cssSourceMapCommentPattern =
  /\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\/[\t ]*(?:\r?\n|$)/g;

function assertCssMerge(condition: boolean, invariant: string): asserts condition {
  if (!condition) {
    throw new Error(`FlowDoc CSS merge failed: ${invariant}`);
  }
}

export default defineConfig({
  async onSuccess() {
    const entryUrl = new URL('./dist/index.js', import.meta.url);
    const cssUrl = new URL('./dist/index.css', import.meta.url);
    const [source, styles, viewerStyles] = await Promise.all([
      readFile(entryUrl, 'utf8'),
      readFile(cssUrl, 'utf8'),
      readFile(new URL('../pdf-viewer/dist/index.css', import.meta.url), 'utf8'),
    ]);
    const externalImports = source.match(externalCssImportPattern) ?? [];
    const bundledSource = source.replace(externalCssImportPattern, '');
    assertCssMerge(
      !bundledSource.includes('flowdoc-pdf/styles.css'),
      'dist/index.js retains the duplicated flowdoc-pdf/styles.css import',
    );
    if (externalImports.length === 0) {
      assertCssMerge(
        styles.includes('.lce-pdf-backdrop'),
        'dist/index.js has no flowdoc-pdf/styles.css import and dist/index.css lacks .lce-pdf-backdrop; refusing to drop the viewer CSS',
      );
    }

    const sourceMapComments = styles.match(cssSourceMapCommentPattern) ?? [];
    const baseSourceMapComment = sourceMapComments.at(-1)?.trim();
    const baseStyles = styles.replace(cssSourceMapCommentPattern, '').trimEnd();
    const packagedViewerStyles = viewerStyles
      .replace(cssSourceMapCommentPattern, '')
      .trim();
    const mergedStyles = `${baseStyles}\n${packagedViewerStyles}${
      baseSourceMapComment ? `\n${baseSourceMapComment}` : ''
    }\n`;
    const outputSource = `${
      bundledSource.startsWith(cssBanner) ? '' : cssBanner
    }${bundledSource}`;

    await Promise.all([
      writeFile(entryUrl, outputSource),
      writeFile(cssUrl, mergedStyles),
    ]);
    const [writtenSource, writtenStyles] = await Promise.all([
      readFile(entryUrl, 'utf8'),
      readFile(cssUrl, 'utf8'),
    ]);
    assertCssMerge(
      writtenStyles.includes('.lce-pdf-backdrop'),
      'dist/index.css is missing the .lce-pdf-backdrop viewer rule after writing',
    );
    assertCssMerge(
      !writtenSource.includes('flowdoc-pdf/styles.css'),
      'dist/index.js contains the duplicated flowdoc-pdf/styles.css import after writing',
    );
    assertCssMerge(
      writtenSource.startsWith(cssBanner),
      'dist/index.js is missing the index.css import banner after writing',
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
