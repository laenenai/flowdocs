#!/usr/bin/env node
// Generates the Tier 1 gate corpus: synthetic PDF fixtures plus a provenance
// record (id, path, source, license, sha256, notes) per fixture.
//
//   node scripts/pdf-corpus/generate.mjs
//
// Sources are committed under scripts/pdf-corpus/sources/ (HTML, CSV, and
// flat-ODF); rendered fixtures land in the gitignored
// packages/pdfium-wasm/test-fixtures/generated/ directory, like the wasm
// build artifacts. Every input is synthetic: the corpus never contains
// customer, personal, or third-party data, so every fixture carries the
// repository's MIT license.
//
// Determinism: pdf-lib fixtures pin their creation dates to the Unix epoch,
// soffice output is re-serialized with epoch dates, no XMP metadata stream,
// and a pinned trailer /ID (LibreOffice stamps a fresh random one into every
// conversion), and seeded noise drives the fake scans — so regenerating on
// the same toolchain reproduces byte-identical fixtures and therefore an
// unchanged provenance.json.
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PDFDict, PDFHexString, PDFName, PDFRawStream, PDFRef, PDFDocument, StandardFonts, degrees, rgb} from 'pdf-lib';
import sharp from 'sharp';
import {mergePublicProvenance, readManifest} from './fetch-public.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCES = join(ROOT, 'scripts/pdf-corpus/sources');
const GENERATED = join(ROOT, 'packages/pdfium-wasm/test-fixtures/generated');
const PROVENANCE = join(ROOT, 'scripts/pdf-corpus/provenance.json');
const PUBLIC_SOURCES = join(ROOT, 'scripts/pdf-corpus/public-sources.json');
const EPOCH = new Date(0);
const LIMIT_BYTES = 15 * 1024 * 1024;
const LICENSE = 'MIT';

const fixtures = [];
let failures = 0;

function fail(message) {
  failures += 1;
  console.error(`✗ ${message}`);
}

function record(id, file, source, notes) {
  const bytes = readFileSync(file);
  const size = statSync(file).size;
  if (size === 0) fail(`${id}: empty file`);
  if (size >= LIMIT_BYTES) fail(`${id}: ${size} bytes is not under the 15 MiB cap`);
  fixtures.push({
    id,
    path: relative(ROOT, file),
    source,
    license: LICENSE,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    notes,
  });
}

// Runs a command, returning {ok, stdout, stderr}; throws on a missing binary.
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {encoding: 'utf8', ...options});
  if (result.error) throw new Error(`unable to run ${command}: ${result.error.message}`);
  return {ok: result.status === 0, stdout: result.stdout, stderr: result.stderr};
}

// Runs pdftoppm, preferring a plain pdftoppm on the PATH and falling back
// to the mise-pinned poppler through `mise exec --`. Throws when neither
// binary is usable.
function runPdftoppm(args) {
  const direct = spawnSync('pdftoppm', args, {encoding: 'utf8'});
  if (!direct.error && direct.status === 0) return {stdout: direct.stdout, stderr: direct.stderr};
  const viaMise = spawnSync('mise', ['exec', '--', 'pdftoppm', ...args], {encoding: 'utf8'});
  if (viaMise.error) {
    throw new Error('neither pdftoppm nor mise is available to rasterize fixtures');
  }
  if (viaMise.status !== 0) {
    throw new Error(`pdftoppm failed (${viaMise.status}): ${viaMise.stderr}`);
  }
  return {stdout: viaMise.stdout, stderr: viaMise.stderr};
}

// Probes the poppler version; `-v` may exit non-zero on some builds, so the
// version string is matched from combined output of either binary.
function pdftoppmVersion() {
  for (const [command, args] of [['pdftoppm', ['-v']], ['mise', ['exec', '--', 'pdftoppm', '-v']]]) {
    const result = spawnSync(command, args, {encoding: 'utf8'});
    if (result.error) continue;
    const match = `${result.stdout ?? ''}${result.stderr ?? ''}`.match(/pdftoppm version (\S+)/);
    if (match) return match[1];
  }
  throw new Error('unable to determine the poppler version (pdftoppm -v)');
}

function toolVersion(command, args, pattern) {
  const {stdout, stderr} = run(command, args);
  const match = (stdout + stderr).match(pattern);
  if (!match) throw new Error(`unable to determine the ${command} version`);
  return match[1];
}

function packageVersion(name) {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8'));
  return manifest.version;
}

// ---------------------------------------------------------------------------
// Source files (committed): HTML, CSV, and flat ODF.
// ---------------------------------------------------------------------------

const html = (title, body) =>
  `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${title}</title></head>
<body>
${body}
</body>
</html>
`;

const textReportEn = html(
  'Quarterly system review',
  `  <h1>Quarterly system review</h1>
  <h2>Summary</h2>
  <p>
    This synthetic report exercises plain prose rendering: paragraphs that
    flow across lines, headings at several levels, and mixed inline
    punctuation such as dashes — like this one — plus parentheses (rarely
    nested (twice)) and ellipses… all of which the text extractor must
    preserve in reading order.
  </p>
  <p>
    The second paragraph repeats the layout stress with different line
    lengths so that wrapped text, hyphenation boundaries, and font metrics
    vary across the page. No real names, accounts, or customer data appear
    anywhere in this document; every sentence is generated filler for the
    gate corpus.
  </p>
  <h2>Findings</h2>
  <ol>
    <li>Tile rendering stays within the clip rectangle for fractional scales.</li>
    <li>Text extraction reports characters in PDFium reading order.</li>
    <li>Page geometry accounts for rotation and crop boxes.</li>
  </ol>
  <h2>Risks</h2>
  <ul>
    <li>Large pages multiply tile counts quadratically.</li>
    <li>Image-only scans carry no extractable text.</li>
  </ul>
  <blockquote>
    Prepared by scripts/pdf-corpus/generate.mjs. This document is synthetic.
  </blockquote>
  <p>
    A final paragraph pushes the document past one page so pagination joins
    the covered surface. It also holds a longer run of ordinary words to
    give the per-character extraction path a realistic workload, with the
    last sentence ending on a simple period.
  </p>
`,
);

const textTable = html(
  'Capacity table',
  `  <h1>Capacity table</h1>
  <p>A table-heavy layout with dense numeric cells.</p>
  <table>
    <tr><th>Region</th><th>Nodes</th><th>Cores</th><th>Memory</th></tr>
    <tr><td>north</td><td>12</td><td>96</td><td>384 GiB</td></tr>
    <tr><td>south</td><td>8</td><td>64</td><td>256 GiB</td></tr>
    <tr><td>east</td><td>15</td><td>120</td><td>480 GiB</td></tr>
    <tr><td>west</td><td>6</td><td>48</td><td>192 GiB</td></tr>
    <tr><td>central</td><td>21</td><td>168</td><td>672 GiB</td></tr>
  </table>
  <p>Row and column alignment is the render target of this fixture.</p>
`,
);

const textHyperlinks = html(
  'Links and inline styles',
  `  <h1>Links and inline styles</h1>
  <p>
    Visit the <a href="https://example.test/gate">gate overview</a> or the
    <a href="https://example.test/corpus">corpus index</a> for details.
    Inline styles like <b>bold</b>, <i>italic</i>, and <code>monospace</code>
    appear in running text.
  </p>
  <p>
    A second link lands mid-paragraph: see the
    <a href="https://example.test/rotation">rotation notes</a> for the
    rotated CropBox fixture. Anchors, fonts, and underline decorations are
    extracted as ordinary characters here.
  </p>
`,
);

const textCjk = html(
  '多言語サンプル',
  `  <h1>多言語サンプル文档</h1>
  <p>这是一段简体中文文本，用来测试 PDF 文本抽取与渲染。第二行加入标点符号：句号、逗号、顿号与引号「这样」。</p>
  <p>これは日本語のテキストです。長音「ー」や句点「。」を含めて、抽出順序を確認します。カタカナとひらがなの混ざった文も含まれます。</p>
  <p>이것은 한국어 텍스트입니다. 한글과 라틴 문자가 섞인 문장으로 읽는 순서를 검증합니다.</p>
`,
);

const textArabic = html(
  'نص عربي',
  `  <h1 dir="rtl">تقرير تجريبي</h1>
  <p dir="rtl">هذا نص عربي توليدي لاختبار استخراج النصوص والاتجاه من اليمين إلى اليسار. الجملة الثانية تحتوي على أرقام ١٢٣ وفواصل، مثل هذا.</p>
  <p dir="rtl">فقرة ثانية بجمل متعددة للتأكد من التفاف الأسطر وترتيب الحروف في الصفحة المعروضة.</p>
`,
);

const textHebrew = html(
  'טקסט עברי',
  `  <h1 dir="rtl">דוח לדוגמה</h1>
  <p dir="rtl">זהו טקסט עברי סינתטי לבדיקת חילוץ טקסט וכיווניות מימין לשמאל. המשפט השני כולל מספרים 123 וסימני פיסוק, כמו אלה.</p>
  <p dir="rtl">פסקה שנייה עם כמה משפטים כדי לבדוק שבירת שורות וסדר תווים בעמוד.</p>
`,
);

const textMixedScripts = html(
  'Mixed scripts',
  `  <h1>汉字と한글 mixed</h1>
  <p>Latin 汉字 日本語 한국어 and digits 0123456789 share one line.</p>
  <p dir="rtl">مرحبا بالعالم — نص عربي للاختبار.</p>
  <p dir="rtl">שלום עולם — טקסט עברי לבדיקה.</p>
  <p>Bi-directional and wide-glyph scripts on a single page stress reading-order extraction.</p>
`,
);

const textEmojiSymbols = html(
  'Symbols and fallback glyphs',
  `  <h1>Symbols and fallback glyphs</h1>
  <p>Checkmarks and crosses: ✓ ✗ ✔ ✘. Stars: ★ ☆ ✦. Arrows: → ← ↑ ↓ ⇒.</p>
  <p>Math: ± × ÷ ≠ ≈ ≤ ≥ ∞ ∑ √ π. Quotes: “curly” ‘single’ «guillemets».</p>
  <p>Emoji: 😀 🎉 📄 🔒 🧪 — rendered through font fallback when a glyph is missing.</p>
  <p>Dashes and spaces: hyphen - en dash – em dash — ellipsis … thin space hair space.</p>
`,
);

const spreadsheetCsv = `region,nodes,cores,memory_gib,storage_tib
north,12,96,384,1.5
south,8,64,256,1.0
east,15,120,480,2.0
west,6,48,192,0.5
central,21,168,672,3.5
`;

const ODF_HEADER = `<?xml version="1.0" encoding="UTF-8"?>`;
const ODF_NAMESPACES = Object.entries({
  office: 'urn:oasis:names:tc:opendocument:xmlns:office:1.0',
  style: 'urn:oasis:names:tc:opendocument:xmlns:style:1.0',
  text: 'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
  table: 'urn:oasis:names:tc:opendocument:xmlns:table:1.0',
  draw: 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',
  fo: 'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0',
  svg: 'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0',
})
  .map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`)
  .join('\n  ');

function fodtDocument(body) {
  return `${ODF_HEADER}
<office:document
  ${ODF_NAMESPACES}
  office:version="1.2"
  office:mimetype="application/vnd.oasis.opendocument.text">
  <office:automatic-styles>
    <style:style style:name="Pbreak" style:family="paragraph">
      <style:paragraph-properties fo:break-before="page"/>
    </style:style>
    <style:style style:name="H1" style:family="paragraph">
      <style:text-properties fo:font-size="20pt" fo:font-weight="bold"/>
    </style:style>
    <style:style style:name="Body" style:family="paragraph">
      <style:text-properties fo:font-size="11pt"/>
    </style:style>
  </office:automatic-styles>
  <office:body>
    <office:text>
${body}
    </office:text>
  </office:body>
</office:document>
`;
}

const pageBreaksPages = [
  ['Long document layout', 'This page-break fixture keeps exactly one paragraph per page.'],
  ['Page two', 'Each page starts with a heading and a short body paragraph, so page counts are predictable for the gate.'],
  ['Page three', 'A slightly longer paragraph that still fits on the page without wrapping into a second block of filler text or forcing extra spacing between lines.'],
  ['Page four', 'Short entry.'],
  ['Page five', 'Headings and paragraphs alternate so the extractor sees a repeated, regular structure across pages.'],
  ['Page six', 'Another paragraph, followed on the next page by the penultimate entry of this fixture.'],
  ['Page seven', 'Nearly done; the final page follows this one.'],
  ['Page eight', 'The last page of the page-break fixture.'],
];

const textPagebreaks = fodtDocument(
  pageBreaksPages
    .map(([heading, body], index) => {
      // Every page after the first is forced with an empty break-before
      // paragraph, so the document has exactly one heading page per entry.
      const breakBefore = index === 0 ? '' : '<text:p text:style-name="Pbreak"/>\n      ';
      return `${breakBefore}<text:p text:style-name="H1">${heading}</text:p>
      <text:p text:style-name="Body">${body}</text:p>`;
    })
    .join('\n      '),
);

function fodt500Pages() {
  const pages = ['<text:p text:style-name="Body">Page 1 of 500. Synthetic long-document fixture for the PDFium gate; this paragraph is short so the file stays well under the 15 MiB cap.</text:p>'];
  for (let n = 2; n <= 500; n++) {
    pages.push(
      `<text:p text:style-name="Pbreak">Page ${n} of 500. Synthetic long-document fixture for the PDFium gate; this paragraph is short so the file stays well under the 15 MiB cap.</text:p>`,
    );
  }
  return fodtDocument(pages.join('\n'));
}

const spreadsheetFormulas = `${ODF_HEADER}
<office:document
  ${ODF_NAMESPACES}
  office:version="1.2"
  office:mimetype="application/vnd.oasis.opendocument.spreadsheet">
  <office:body>
    <office:spreadsheet>
      <table:table table:name="Budget">
${[
  ['Region', 'Q1', 'Q2', 'Q3', 'Q4'],
  ['north', 120, 135, 150, 160],
  ['south', 98, 101, 118, 124],
  ['east', 141, 128, 137, 149],
  ['west', 77, 85, 91, 96],
]
  .map(
    (row, rowIndex) =>
      `        <table:table-row>\n${row
        .map((cell) =>
          typeof cell === 'string'
            ? `          <table:table-cell office:value-type="string"><text:p>${cell}</text:p></table:table-cell>`
            : `          <table:table-cell office:value-type="float" office:value="${cell}"><text:p>${cell}</text:p></table:table-cell>`,
        )
        .join('\n')}\n        </table:table-row>`,
  )
  .join('\n')}
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>total</text:p></table:table-cell>
${[1, 2, 3, 4]
  .map(
    (column) =>
      `          <table:table-cell table:formula="of:=SUM([.${String.fromCharCode(64 + column)}2:.${String.fromCharCode(64 + column)}5])" office:value-type="float" office:value="${[436, 449, 496, 529][column - 1]}"><text:p>${[436, 449, 496, 529][column - 1]}</text:p></table:table-cell>`,
  )
  .join('\n')}
        </table:table-row>
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>average</text:p></table:table-cell>
${[1, 2, 3, 4]
  .map(
    (column) =>
      `          <table:table-cell table:formula="of:=AVERAGE([.${String.fromCharCode(64 + column)}2:.${String.fromCharCode(64 + column)}5])" office:value-type="float" office:value="${[109, 112.25, 124, 132.25][column - 1]}"><text:p>${[109, 112.25, 124, 132.25][column - 1]}</text:p></table:table-cell>`,
  )
  .join('\n')}
        </table:table-row>
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document>
`;

const deckSlides = `${ODF_HEADER}
<office:document
  ${ODF_NAMESPACES}
  office:version="1.2"
  office:mimetype="application/vnd.oasis.opendocument.presentation">
  <office:automatic-styles>
    <style:style style:name="dp1" style:family="drawing-page">
      <style:drawing-page-properties/>
    </style:style>
    <style:style style:name="slide-title" style:family="paragraph">
      <style:text-properties fo:font-size="30pt" fo:font-weight="bold"/>
    </style:style>
    <style:style style:name="slide-body" style:family="paragraph">
      <style:text-properties fo:font-size="18pt"/>
    </style:style>
  </office:automatic-styles>
  <office:body>
    <office:presentation>
${[
  ['Gate corpus deck', 'Synthetic slides for the PDFium gate', 'rendered from flat ODF by LibreOffice Impress'],
  ['Slide two', 'Landscape geometry with large type', 'one idea per slide keeps extraction predictable'],
  ['Slide three', 'Tiles align to slide boundaries', 'rotation and clipping stay out of scope here'],
  ['Slide four', 'Text and shapes share the canvas', 'mixed content exercises the font pipeline'],
  ['Slide five', 'Every slide uses the same layout', 'so page-to-page rendering stays comparable'],
  ['Closing slide', 'End of the synthetic deck', 'no customer data appears anywhere'],
]
  .map(
    ([title, line1, line2], index) => `      <draw:page draw:name="slide${index + 1}" draw:style-name="dp1">
        <draw:frame svg:x="2cm" svg:y="4cm" svg:width="22cm" svg:height="3cm">
          <draw:text-box>
            <text:p text:style-name="slide-title">${title}</text:p>
          </draw:text-box>
        </draw:frame>
        <draw:frame svg:x="2cm" svg:y="8cm" svg:width="22cm" svg:height="6cm">
          <draw:text-box>
            <text:p text:style-name="slide-body">${line1}</text:p>
            <text:p text:style-name="slide-body">${line2}</text:p>
          </draw:text-box>
        </draw:frame>
      </draw:page>`,
  )
  .join('\n')}
    </office:presentation>
  </office:body>
</office:document>
`;

const sources = {
  'text-report-en.html': textReportEn,
  'text-table.html': textTable,
  'text-hyperlinks.html': textHyperlinks,
  'text-cjk.html': textCjk,
  'text-arabic.html': textArabic,
  'text-hebrew.html': textHebrew,
  'text-mixed-scripts.html': textMixedScripts,
  'text-emoji-symbols.html': textEmojiSymbols,
  'spreadsheet-csv.csv': spreadsheetCsv,
  'spreadsheet-formulas.fods': spreadsheetFormulas,
  'text-pagebreaks.fodt': textPagebreaks,
  'text-500-pages.fodt': fodt500Pages(),
  'deck-slides.fodp': deckSlides,
};

// ---------------------------------------------------------------------------
// Fixture builders.
// ---------------------------------------------------------------------------

// Re-serializes soffice output with epoch dates, no XMP metadata, and a
// pinned trailer /ID so the same toolchain always produces the same bytes
// (LibreOffice stamps a fresh random ID into every conversion).
async function normalizeSofficePdf(bytes) {
  const pdf = await PDFDocument.load(bytes);
  pdf.setCreationDate(EPOCH);
  pdf.setModificationDate(EPOCH);
  const metadata = pdf.catalog.get(PDFName.of('Metadata'));
  if (metadata) {
    pdf.catalog.delete(PDFName.of('Metadata'));
    if (metadata instanceof PDFRef) pdf.context.delete(metadata);
  }
  const pinnedId = '00112233445566778899aabbccddeeff';
  pdf.context.trailerInfo.ID = pdf.context.obj([
    PDFHexString.of(pinnedId),
    PDFHexString.of(pinnedId),
  ]);
  return pdf.save();
}

async function convertSourcesWithSoffice(sofficeVersion) {
  const profile = mkdtempSync(join(tmpdir(), 'corpus-lo-'));
  const args = [
    '--headless',
    `-env:UserInstallation=file://${profile}`,
    '--convert-to',
    'pdf',
    '--outdir',
    GENERATED,
  ];
  for (const name of Object.keys(sources)) args.push(join(SOURCES, name));
  const result = run('soffice', args);
  rmSync(profile, {recursive: true, force: true});
  const missing = Object.keys(sources).filter(
    (name) => !existsSync(join(GENERATED, name.replace(/\.(html|csv|fodt|fods|fodp)$/, '.pdf'))),
  );
  if (missing.length > 0) {
    throw new Error(`soffice did not produce: ${missing.join(', ')}\n${result.stdout}\n${result.stderr}`);
  }

  const sourceNote = `scripts/pdf-corpus/sources/{name} rendered with soffice --headless --convert-to pdf (LibreOffice ${sofficeVersion})`;
  const notesFor = {
    'text-report-en': 'multi-page English report with headings, lists, and a quote; pagination and reading-order target',
    'text-table': 'HTML table with header row and numeric cells; alignment and extraction target',
    'text-hyperlinks': 'anchor and inline-style runs inside paragraphs; link annotation tolerance target',
    'text-cjk': 'simplified Chinese, Japanese, and Korean paragraphs; CJK glyph and extraction target',
    'text-arabic': 'right-to-left Arabic paragraphs with Arabic-Indic digits; RTL extraction target',
    'text-hebrew': 'right-to-left Hebrew paragraphs; RTL extraction target',
    'text-mixed-scripts': 'CJK, Arabic, Hebrew, and Latin on one page; mixed reading-order stress',
    'text-emoji-symbols': 'dingbats, math symbols, curly quotes, and emoji; font-fallback stress',
    'spreadsheet-csv': 'CSV converted through Calc; tabular layout and page-fit target',
    'spreadsheet-formulas': 'flat-ODF spreadsheet with SUM and AVERAGE formulas; grid rendering target',
    'text-pagebreaks': 'eight one-paragraph pages forced by ODF page breaks; page-count contract fixture',
    'text-500-pages': '500-page long document kept small on purpose (plan ruling R4); cold-paging and long-document gate fixture',
    'deck-slides': 'six landscape slides from flat-ODF Impress; large-type landscape rendering target',
  };
  for (const name of Object.keys(sources)) {
    const id = name.replace(/\.(html|csv|fodt|fods|fodp)$/, '');
    const file = join(GENERATED, `${id}.pdf`);
    writeFileSync(file, await normalizeSofficePdf(readFileSync(file)));
    record(id, file, sourceNote.replace('{name}', name), notesFor[id]);
  }
}

// Sharp-rendered SVG scenes, embedded as PDF pages through pdf-lib.
const svg = (width, height, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`;

const photoLandscapeSvg = svg(
  1920,
  1200,
  `<defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#0b2a5b"/><stop offset="0.62" stop-color="#7fb2e5"/><stop offset="1" stop-color="#f4c78f"/>
    </linearGradient>
    <linearGradient id="hillFar" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#3f7a55"/><stop offset="1" stop-color="#1d3f2b"/>
    </linearGradient>
  </defs>
  <rect width="1920" height="1200" fill="url(#sky)"/>
  <circle cx="1560" cy="380" r="140" fill="#ffd27a"/>
  <circle cx="1560" cy="380" r="180" fill="#ffd27a" opacity="0.25"/>
  <path d="M0 900 L480 640 L960 940 L1440 700 L1920 960 L1920 1200 L0 1200 Z" fill="url(#hillFar)"/>
  <path d="M0 1040 L640 860 L1280 1080 L1920 900 L1920 1200 L0 1200 Z" fill="#16301f"/>
  <rect y="1140" width="1920" height="60" fill="#0d2415"/>`,
);

const photoPortraitSvg = svg(
  1200,
  1800,
  `<defs>
    <linearGradient id="night" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#07142e"/><stop offset="1" stop-color="#3a5a8c"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="1800" fill="url(#night)"/>
  <circle cx="300" cy="360" r="110" fill="#f2f0d8"/>
  <circle cx="330" cy="330" r="110" fill="#07142e"/>
  <path d="M0 1350 L300 900 L520 1180 L760 780 L1200 1420 L1200 1800 L0 1800 Z" fill="#101c33"/>
  <path d="M0 1560 L420 1240 L820 1520 L1200 1360 L1200 1800 L0 1800 Z" fill="#0a1222"/>
  <g fill="#e8e6ff"><circle cx="150" cy="150" r="2"/><circle cx="420" cy="90" r="2"/><circle cx="700" cy="200" r="2"/><circle cx="950" cy="120" r="2"/><circle cx="1080" cy="300" r="2"/></g>`,
);

const gradientSvg = svg(
  1200,
  800,
  `<defs>
    <linearGradient id="axial" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#d92b2b"/><stop offset="0.5" stop-color="#7a3fb0"/><stop offset="1" stop-color="#2b4bd9"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="800" fill="url(#axial)"/>
  <rect x="0" y="720" width="1200" height="80" fill="#ffffff" opacity="0.35"/>`,
);

const alphaSvg = svg(
  800,
  600,
  `<rect width="800" height="600" fill="#000000" fill-opacity="0"/>
  <circle cx="260" cy="300" r="150" fill="#2b6fd9"/>
  <circle cx="540" cy="300" r="150" fill="#d92b2b" fill-opacity="0.55"/>
  <rect x="230" y="430" width="340" height="60" fill="#f2d53c" fill-opacity="0.4"/>`,
);

const largeSvg = svg(
  4000,
  3000,
  `<defs>
    <radialGradient id="glow" cx="0.5" cy="0.45" r="0.75">
      <stop offset="0" stop-color="#f8f4e8"/><stop offset="0.55" stop-color="#c8b98a"/><stop offset="1" stop-color="#2a2416"/>
    </radialGradient>
  </defs>
  <rect width="4000" height="3000" fill="url(#glow)"/>
  <g fill="none" stroke="#1f1a10" stroke-opacity="0.5">
    <circle cx="2000" cy="1350" r="420"/><circle cx="2000" cy="1350" r="620"/><circle cx="2000" cy="1350" r="820"/>
    <circle cx="2000" cy="1350" r="1020"/><circle cx="2000" cy="1350" r="1220"/>
  </g>`,
);

const tileSvg = svg(
  200,
  200,
  `<rect width="200" height="200" fill="#1c5f8c"/>
  <path d="M100 20 L180 100 L100 180 L20 100 Z" fill="#f2d53c"/>
  <circle cx="100" cy="100" r="28" fill="#d92b2b"/>`,
);

async function newPdf() {
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(EPOCH);
  pdf.setModificationDate(EPOCH);
  return pdf;
}

async function pageWithImage(pdf, bytes, type) {
  const image = type === 'jpg' ? await pdf.embedJpg(bytes) : await pdf.embedPng(bytes);
  const aspect = image.width / image.height;
  const width = image.width / 2;
  const height = image.height / 2;
  const page = pdf.addPage([width, height]);
  page.drawImage(image, {x: 0, y: 0, width, height: width / aspect});
  return page;
}

async function buildImageFixtures(pdfLibVersion, sharpVersion) {
  const source = `scripts/pdf-corpus/generate.mjs (sharp ${sharpVersion} SVG scene + pdf-lib ${pdfLibVersion})`;
  const jpegLandscape = await sharp(Buffer.from(photoLandscapeSvg)).jpeg({quality: 82}).toBuffer();
  const jpegPortrait = await sharp(Buffer.from(photoPortraitSvg)).jpeg({quality: 82}).toBuffer();
  const gradientPng = await sharp(Buffer.from(gradientSvg)).png().toBuffer();
  const alphaPng = await sharp(Buffer.from(alphaSvg)).png().toBuffer();
  const largePng = await sharp(Buffer.from(largeSvg)).png().toBuffer();
  const tilePng = await sharp(Buffer.from(tileSvg)).png().toBuffer();

  const build = async (id, bytes, type, notes) => {
    const pdf = await newPdf();
    await pageWithImage(pdf, bytes, type);
    const file = join(GENERATED, `${id}.pdf`);
    writeFileSync(file, await pdf.save());
    record(id, file, source, notes);
  };

  await build('image-jpeg-landscape', jpegLandscape, 'jpg', 'full-bleed landscape DCTDecode photo; JPEG decode path');
  await build('image-jpeg-portrait', jpegPortrait, 'jpg', 'portrait JPEG photo; aspect-ratio and portrait geometry');
  await build('image-png-alpha', alphaPng, 'png', 'PNG with per-pixel alpha and semi-transparent fills; SMask/alpha path');
  await build('image-gradient', gradientPng, 'png', 'axial color gradient image; smooth-shade rendering target');
  await build('image-png-large', largePng, 'png', '4000x3000 image on a small page; downscale and memory stress');

  // A multi-page image document, one distinct image per page.
  const multi = await newPdf();
  await pageWithImage(multi, jpegLandscape, 'jpg');
  await pageWithImage(multi, gradientPng, 'png');
  await pageWithImage(multi, alphaPng, 'png');
  const multiFile = join(GENERATED, 'image-multi-page.pdf');
  writeFileSync(multiFile, await multi.save());
  record(
    'image-multi-page',
    multiFile,
    source,
    'three image-only pages of different kinds (JPEG, PNG, alpha PNG); per-page image handling',
  );

  // One small image tiled in a 4x4 grid.
  const tiled = await newPdf();
  const tiledPage = tiled.addPage([612, 792]);
  const tile = await tiled.embedPng(tilePng);
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      tiledPage.drawImage(tile, {x: 60 + column * 128, y: 96 + row * 128, width: 120, height: 120});
    }
  }
  const tiledFile = join(GENERATED, 'image-tiled.pdf');
  writeFileSync(tiledFile, await tiled.save());
  record('image-tiled', tiledFile, source, 'the same PNG drawn sixteen times; repeated XObject references');
}

async function buildBoxFixtures(pdfLibVersion) {
  const source = `scripts/pdf-corpus/generate.mjs (pdf-lib ${pdfLibVersion})`;
  const font = async (pdf) => {
    const regular = await pdf.embedFont(StandardFonts.Helvetica);
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    return {regular, bold};
  };

  const drawContent = (page, fonts, label) => {
    page.drawText(label, {x: 60, y: 720, size: 24, font: fonts.bold});
    page.drawText(
      'Rotation and boxes are page metadata; content coordinates stay in user space.',
      {x: 60, y: 690, size: 12, font: fonts.regular},
    );
    const colors = [[0.85, 0.2, 0.2], [0.2, 0.6, 0.85], [0.95, 0.75, 0.1], [0.3, 0.75, 0.4]];
    colors.forEach(([r, g, b], index) => {
      page.drawRectangle({
        x: 60 + index * 30,
        y: 140 + index * 60,
        width: 420,
        height: 40,
        color: rgb(r, g, b),
      });
    });
    page.drawText('bottom-left origin', {x: 60, y: 90, size: 12, font: fonts.regular});
  };

  // The page_info/render_tile contract fixture: rotated AND cropped.
  const rotated = await newPdf();
  const rotatedFonts = await font(rotated);
  const rotatedPage = rotated.addPage([612, 792]);
  drawContent(rotatedPage, rotatedFonts, 'Rotated CropBox page');
  rotatedPage.setMediaBox(0, 0, 612, 792);
  rotatedPage.setCropBox(36, 36, 540, 720);
  rotatedPage.setRotation(degrees(90));
  const rotatedFile = join(GENERATED, 'rotated-cropbox.pdf');
  writeFileSync(rotatedFile, await rotated.save());
  record(
    'rotated-cropbox',
    rotatedFile,
    source,
    '90-degree rotation with a CropBox inside the MediaBox; page_info + render_tile contract fixture (plan ruling R5)',
  );

  // Pure rotation variants.
  for (const angle of [180, 270]) {
    const pdf = await newPdf();
    const fonts = await font(pdf);
    const page = pdf.addPage([612, 792]);
    drawContent(page, fonts, `Rotated ${angle} page`);
    page.setRotation(degrees(angle));
    const file = join(GENERATED, `rotated-${angle}.pdf`);
    writeFileSync(file, await pdf.save());
    record(
      `rotated-${angle}`,
      file,
      source,
      `${angle}-degree page rotation without a crop box; display-size swap and rotation normalization`,
    );
  }

  // CropBox offset without rotation; content crosses the crop edge.
  const cropped = await newPdf();
  const croppedFonts = await font(cropped);
  const croppedPage = cropped.addPage([612, 792]);
  drawContent(croppedPage, croppedFonts, 'Cropped page');
  croppedPage.setCropBox(72, 72, 468, 648);
  const croppedFile = join(GENERATED, 'cropbox-offset.pdf');
  writeFileSync(croppedFile, await cropped.save());
  record(
    'cropbox-offset',
    croppedFile,
    source,
    'CropBox offset toward the top-right corner; visible clipping of content outside the box',
  );

  // MediaBox with a non-zero origin; user space and the visible area diverge.
  const shifted = await newPdf();
  const shiftedFonts = await font(shifted);
  const shiftedPage = shifted.addPage([612, 792]);
  drawContent(shiftedPage, shiftedFonts, 'Shifted MediaBox page');
  shiftedPage.setMediaBox(20, 30, 612, 792);
  const shiftedFile = join(GENERATED, 'mediabox-nonzero-origin.pdf');
  writeFileSync(shiftedFile, await shifted.save());
  record(
    'mediabox-nonzero-origin',
    shiftedFile,
    source,
    'MediaBox origin at (20, 30) while content spans 0..612 x 0..792; non-zero box-origin handling',
  );

  // Native PDF transparency: overlapping shapes with alpha via ExtGState.
  const transparent = await newPdf();
  const transparentFonts = await font(transparent);
  const transparencyPage = transparent.addPage([612, 792]);
  transparencyPage.drawText('Transparency', {x: 60, y: 720, size: 24, font: transparentFonts.bold});
  transparencyPage.drawRectangle({x: 80, y: 320, width: 260, height: 260, color: rgb(0.2, 0.5, 0.9), opacity: 0.6});
  transparencyPage.drawRectangle({x: 220, y: 180, width: 260, height: 260, color: rgb(0.9, 0.3, 0.2), opacity: 0.45});
  transparencyPage.drawEllipse({x: 360, y: 380, xScale: 130, yScale: 130, color: rgb(0.95, 0.8, 0.1), opacity: 0.55});
  transparencyPage.drawText('alpha blend', {x: 90, y: 240, size: 16, font: transparentFonts.regular, opacity: 0.7});
  const transparencyFile = join(GENERATED, 'transparency-native.pdf');
  writeFileSync(transparencyFile, await transparent.save());
  record(
    'transparency-native',
    transparencyFile,
    source,
    'overlapping vector shapes with PDF ExtGState alpha; native transparency compositing',
  );

  // Native axial shading painted with the raw `sh` operator.
  const shaded = await newPdf();
  const context = shaded.context;
  const shadingPage = shaded.addPage([612, 792]);
  const functionRef = context.register(
    context.obj({
      FunctionType: 2,
      Domain: [0, 1],
      C0: [0.05, 0.25, 0.75],
      C1: [0.95, 0.35, 0.1],
      N: 1,
    }),
  );
  const shadingRef = context.register(
    context.obj({
      ShadingType: 2,
      ColorSpace: 'DeviceRGB',
      Coords: [0, 792, 612, 0],
      Extend: [true, true],
      Function: functionRef,
    }),
  );
  shadingPage.node.normalizedEntries().Resources.set(PDFName.of('Shading'), context.obj({Sh1: shadingRef}));
  const streamRef = context.register(
    PDFRawStream.of(
      PDFDict.fromMapWithContext(new Map(), context),
      Buffer.from('q\n0 0 612 792 re W n\n/Sh1 sh\nQ\n'),
    ),
  );
  // The page has no other content yet, so Contents becomes this one stream.
  shadingPage.node.set(PDFName.of('Contents'), context.obj([streamRef]));
  const shadingFile = join(GENERATED, 'shading-axial.pdf');
  writeFileSync(shadingFile, await shaded.save());
  record('shading-axial', shadingFile, source, 'axial shading dictionary painted via the raw sh operator; gradient rasterization path');

  // Minimal one-word document: the smallest well-formed gate input.
  const tiny = await newPdf();
  const tinyFonts = await font(tiny);
  const tinyPage = tiny.addPage([200, 200]);
  tinyPage.drawText('gate', {x: 70, y: 96, size: 24, font: tinyFonts.bold});
  const tinyFile = join(GENERATED, 'tiny-one-word.pdf');
  writeFileSync(tinyFile, await tiny.save());
  record('tiny-one-word', tinyFile, source, 'minimal single-word page; smallest well-formed render and extraction input');
}

function buildMalformedFixtures() {
  // Break the cross-reference pointer: corrupt the startxref keyword and
  // replace its offset with a pointer past the end of the file, leaving the
  // body intact. Strict parsers fail; repair-driven engines must scan.
  const xrefBase = readFileSync(join(GENERATED, 'text-pagebreaks.pdf'));
  const tailAt = xrefBase.lastIndexOf('startxref');
  if (tailAt < 0) throw new Error('no startxref trailer found in the base fixture');
  const corrupt = Buffer.concat([
    xrefBase.subarray(0, tailAt),
    Buffer.from('startxreF\n9999999999\n%%EOF\n', 'latin1'),
  ]);
  const xrefFile = join(GENERATED, 'malformed-broken-xref.pdf');
  writeFileSync(xrefFile, corrupt);
  record(
    'malformed-broken-xref',
    xrefFile,
    'byte edit of text-pagebreaks.pdf in scripts/pdf-corpus/generate.mjs (corrupted startxref keyword and offset)',
    'damaged cross-reference pointer with an intact object body; the engine must repair or reject it, never crash (typed-error boundary)',
  );

  // Truncate a multi-page document mid-stream: no %%EOF, no trailer.
  const truncBase = readFileSync(join(GENERATED, 'text-report-en.pdf'));
  const truncated = truncBase.subarray(0, Math.floor(truncBase.length * 0.55));
  const truncatedFile = join(GENERATED, 'truncated-stream.pdf');
  writeFileSync(truncatedFile, truncated);
  record(
    'truncated-stream',
    truncatedFile,
    'byte truncation of text-report-en.pdf at 55% length in scripts/pdf-corpus/generate.mjs',
    'cut mid-object without an EOF marker; truncated-input robustness fixture',
  );
}

// Deterministic PRNG so fake scans regenerate byte-identically.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function buildFakeScans(pdfLibVersion, popplerVersion) {
  const source = (base) =>
    `rasterized from ${base}.pdf (poppler ${popplerVersion} pdftoppm) and re-wrapped with pdf-lib ${pdfLibVersion} in scripts/pdf-corpus/generate.mjs`;
  const scans = [
    {
      id: 'fake-scan-grayscale',
      base: 'text-report-en',
      dpi: 150,
      grayscale: true,
      notes: 'grayscale rasterized page with seeded sensor noise; image-only scan without a text layer',
    },
    {
      id: 'fake-scan-color',
      base: 'deck-slides',
      dpi: 100,
      grayscale: false,
      notes: 'color rasterized slide with seeded noise; landscape image-only scan',
    },
  ];
  for (const {id, base, dpi, grayscale, notes} of scans) {
    const work = mkdtempSync(join(tmpdir(), `corpus-scan-${id}-`));
    try {
      const pdfPath = join(GENERATED, `${base}.pdf`);
      runPdftoppm(['-png', '-r', String(dpi), '-f', '1', '-l', '1', pdfPath, join(work, 'page')]);
      const rendered = readdirSync(work).find((name) => name.endsWith('.png'));
      if (!rendered) throw new Error('pdftoppm produced no PNG');

      const image = sharp(join(work, rendered));
      const pipeline = grayscale ? image.grayscale().linear(1.04, -6) : image.linear(1.02, -3);
      const {data, info} = await pipeline.raw().toBuffer({resolveWithObject: true});
      const rng = mulberry32(0x5eed_0001);
      for (let i = 0; i < data.length; i++) {
        const noise = (rng() * 2 - 1) * 9;
        data[i] = Math.max(0, Math.min(255, Math.round(data[i] + noise)));
      }
      const jpeg = await sharp(data, {raw: {width: info.width, height: info.height, channels: info.channels}})
        .jpeg({quality: 78})
        .toBuffer();

      const pdf = await newPdf();
      const basePage = await PDFDocument.load(readFileSync(pdfPath));
      const {width: pageWidth, height: pageHeight} = basePage.getPage(0).getSize();
      const page = pdf.addPage([pageWidth, pageHeight]);
      const embedded = await pdf.embedJpg(jpeg);
      page.drawImage(embedded, {x: 0, y: 0, width: pageWidth, height: pageHeight});
      const file = join(GENERATED, `${id}.pdf`);
      writeFileSync(file, await pdf.save());
      record(id, file, source(base), notes);
    } finally {
      rmSync(work, {recursive: true, force: true});
    }
  }
}

// ---------------------------------------------------------------------------
// Self-checks: generation must fail loudly on any broken invariant.
// ---------------------------------------------------------------------------

async function selfCheck() {
  const load = async (id) =>
    PDFDocument.load(readFileSync(join(GENERATED, `${id}.pdf`)), {throwOnInvalidObject: true});

  const expectedCounts = {
    'text-pagebreaks': 8,
    'text-500-pages': 500,
    'deck-slides': 6,
  };
  for (const [id, count] of Object.entries(expectedCounts)) {
    const pdf = await load(id);
    if (pdf.getPageCount() !== count) {
      fail(`${id}: expected ${count} pages, found ${pdf.getPageCount()}`);
    }
  }

  const rotated = await load('rotated-cropbox');
  const rotatedPage = rotated.getPage(0);
  if (rotatedPage.getRotation().angle !== 90) fail('rotated-cropbox: rotation is not 90 degrees');
  const {width: cropWidth, height: cropHeight} = rotatedPage.getCropBox();
  const {width: mediaWidth, height: mediaHeight} = rotatedPage.getMediaBox();
  if (cropWidth === mediaWidth && cropHeight === mediaHeight) fail('rotated-cropbox: crop box equals media box');
  if (rotated.getPageCount() !== 1) fail('rotated-cropbox: expected exactly one page');

  for (const id of [
    'image-jpeg-landscape',
    'image-jpeg-portrait',
    'image-png-alpha',
    'image-gradient',
    'image-png-large',
    'image-multi-page',
    'image-tiled',
    'fake-scan-grayscale',
    'fake-scan-color',
  ]) {
    const page = (await load(id)).getPage(0);
    const xobjects = page.node.normalizedEntries().XObject;
    if (!xobjects || xobjects.entries().length === 0) fail(`${id}: page has no image XObject`);
  }

  // Both malformed fixtures must remain damaged PDFs — same header, bytes
  // clearly different from their bases — and the truncated one must be
  // unparseable by a strict reader (pdf-lib has a repair fallback for
  // broken cross-references, so only truncation is a strict-reject).
  for (const [id, base] of [
    ['malformed-broken-xref', 'text-pagebreaks.pdf'],
    ['truncated-stream', 'text-report-en.pdf'],
  ]) {
    const bytes = readFileSync(join(GENERATED, `${id}.pdf`));
    const baseBytes = readFileSync(join(GENERATED, base));
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') fail(`${id}: damaged fixture lost its PDF header`);
    if (bytes.equals(baseBytes)) fail(`${id}: fixture is byte-identical to its base`);
  }
  try {
    await load('truncated-stream');
    fail('truncated-stream: pdf-lib parsed a fixture that must stay damaged');
  } catch {
    // Expected: the truncated fixture is missing its tail.
  }

  if (fixtures.length < 30) fail(`only ${fixtures.length} fixtures generated; the gate requires at least 30`);
  const ids = new Set(fixtures.map((f) => f.id));
  if (ids.size !== fixtures.length) fail('duplicate fixture ids in the corpus');
}

// ---------------------------------------------------------------------------

async function main() {
  const started = Date.now();
  rmSync(GENERATED, {recursive: true, force: true});
  mkdirSync(GENERATED, {recursive: true});
  mkdirSync(SOURCES, {recursive: true});
  for (const [name, content] of Object.entries(sources)) {
    writeFileSync(join(SOURCES, name), content);
  }

  const sofficeVersion = toolVersion('soffice', ['--version'], /LibreOffice\s+(\S+)/);
  const popplerVersion = pdftoppmVersion();
  const pdfLibVersion = packageVersion('pdf-lib');
  const sharpVersion = packageVersion('sharp');
  console.log(
    `toolchain: LibreOffice ${sofficeVersion}, poppler ${popplerVersion}, pdf-lib ${pdfLibVersion}, sharp ${sharpVersion}`,
  );

  await convertSourcesWithSoffice(sofficeVersion);
  await buildImageFixtures(pdfLibVersion, sharpVersion);
  await buildBoxFixtures(pdfLibVersion);
  buildMalformedFixtures();
  await buildFakeScans(pdfLibVersion, popplerVersion);
  await selfCheck();

  const provenance = {
    generator: 'scripts/pdf-corpus/generate.mjs',
    policy:
      'Tier 1 fixtures: synthetic inputs only; no customer, personal, or third-party data. Tier 2 public fixtures: permissively licensed public documents, pinned by URL and SHA-256; no court, land, medical, personnel, or other PII-bearing records.',
    toolchain: {
      soffice: `LibreOffice ${sofficeVersion}`,
      poppler: popplerVersion,
      pdfLib: pdfLibVersion,
      sharp: sharpVersion,
    },
    fixtures,
  };
  // Tier 2 public sources are pinned in public-sources.json and downloaded by
  // fetch-public.mjs. Their binaries are gitignored, so they are recorded under
  // "publicFixtures" instead of "fixtures": a test that checks every fixture in
  // "fixtures" exists on disk must not fail on a checkout that has not fetched
  // the (large, third-party) public files.
  mergePublicProvenance(provenance, readManifest(PUBLIC_SOURCES));
  writeFileSync(PROVENANCE, `${JSON.stringify(provenance, null, 2)}\n`);

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  const totalBytes = fixtures.reduce((sum, f) => sum + statSync(join(ROOT, f.path)).size, 0);
  console.log(
    `✓ generated ${fixtures.length} fixtures (${(totalBytes / 1024 / 1024).toFixed(2)} MiB total) in ${(
      (Date.now() - started) /
      1000
    ).toFixed(1)}s`,
  );
  console.log(`✓ provenance: ${relative(ROOT, PROVENANCE)}`);
}

main().catch((error) => {
  console.error(`generator failed: ${error.stack ?? error}`);
  process.exit(1);
});
