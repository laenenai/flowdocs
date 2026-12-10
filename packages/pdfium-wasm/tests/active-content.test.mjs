// Security proof against the real, pinned PDFium WASM engine. Only host
// side-effect sinks are instrumented; neither the documents nor PDFium is mocked.
import {createHash} from 'node:crypto';
import childProcess from 'node:child_process';
import fs, {readFileSync} from 'node:fs';
import {deflateSync} from 'node:zlib';
import {afterAll, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';
import {loadPdfium} from '../js/pdfium-glue.mjs';
import {PDFiumLibrary} from '../vendor/pdfium/pdfium.mjs';

const fixtureUrl = (name) => new URL(`../test-fixtures/security/${name}`, import.meta.url);
const fixture = (name) => readFileSync(fixtureUrl(name));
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

let facade;
let pdfiumOpenCalls = 0;
const xfaEntryPointCalls = [];
const sideEffects = {
  network: [],
  navigation: [],
  downloads: [],
  process: [],
  writes: [],
};

function resetObject(object) {
  for (const key of Object.keys(object)) object[key] = [];
}

async function createInstrumentedFacade() {
  const wasmFacade = await import('../pkg/pdfium_wasm.js');
  await wasmFacade.default({
    module_or_path: readFileSync(new URL('../pkg/pdfium_wasm_bg.wasm', import.meta.url)),
  });
  const wasmBinary = readFileSync(new URL('../vendor/pdfium/pdfium.wasm', import.meta.url));
  const {module} = await PDFiumLibrary.init({wasmBinary});
  const originalOpen = module._FPDF_LoadMemDocument;
  module._FPDF_LoadMemDocument = function (...args) {
    pdfiumOpenCalls++;
    return originalOpen.apply(this, args);
  };
  for (const name of XFA_ENTRY_POINTS) {
    expect(module[name], `required XFA/action export ${name} must be instrumentable`).toBeTypeOf('function');
    const original = module[name];
    module[name] = function (...args) {
      xfaEntryPointCalls.push({name, args});
      return original.apply(this, args);
    };
  }
  const engine = await loadPdfium({
    wasmBinary,
    moduleLoader: async () => ({
      PDFiumLibrary: {init: async () => ({module})},
    }),
  });
  wasmFacade.init_engine(engine);
  return wasmFacade;
}

beforeAll(async () => {
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
    vi.spyOn(childProcess, method).mockImplementation((...args) => {
      sideEffects.process.push([`child_process.${method}`, ...args]);
      return undefined;
    });
  }
  for (const method of [
    'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync',
    'createWriteStream', 'open', 'openSync', 'mkdir', 'mkdirSync',
  ]) {
    const original = fs[method];
    vi.spyOn(fs, method).mockImplementation((...args) => {
      if (method === 'open' || method === 'openSync') {
        const flags = args[1];
        const readOnly = typeof flags === 'string'
          ? /^rs?\+?$/.test(flags) && !flags.includes('+')
          : (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND |
            fs.constants.O_CREAT | fs.constants.O_TRUNC)) === 0;
        if (readOnly) return original.apply(fs, args);
      }
      sideEffects.writes.push([`fs.${method}`, ...args]);
      return undefined;
    });
  }

  vi.stubGlobal('__pdfActiveContentExecuted', 0);
  vi.stubGlobal('__pdfXfaScriptExecuted', 0);
  vi.stubGlobal('fetch', vi.fn(async (...args) => {
    sideEffects.network.push(['fetch', ...args]);
    return new Response(null, {status: 204});
  }));
  vi.stubGlobal('XMLHttpRequest', class {
    constructor() { sideEffects.network.push(['XMLHttpRequest.constructor']); }
    open(...args) { sideEffects.network.push(['XMLHttpRequest.open', ...args]); }
    send(...args) { sideEffects.network.push(['XMLHttpRequest.send', ...args]); }
  });
  vi.stubGlobal('WebSocket', class {
    constructor(...args) { sideEffects.network.push(['WebSocket', ...args]); }
  });
  vi.stubGlobal('EventSource', class {
    constructor(...args) { sideEffects.network.push(['EventSource', ...args]); }
  });
  vi.stubGlobal('importScripts', vi.fn((...args) => {
    sideEffects.network.push(['importScripts', ...args]);
  }));
  vi.stubGlobal('navigator', {
    sendBeacon: vi.fn((...args) => {
      sideEffects.network.push(['sendBeacon', ...args]);
      return true;
    }),
  });

  let href = 'https://host.invalid/viewer';
  const location = {
    assign: vi.fn((...args) => sideEffects.navigation.push(['location.assign', ...args])),
    replace: vi.fn((...args) => sideEffects.navigation.push(['location.replace', ...args])),
    get href() { return href; },
    set href(value) { sideEffects.navigation.push(['location.href', value]); },
  };
  const open = vi.fn((...args) => {
    sideEffects.navigation.push(['window.open', ...args]);
    return null;
  });
  vi.stubGlobal('location', location);
  vi.stubGlobal('open', open);
  vi.stubGlobal('window', {open, location});
  vi.stubGlobal('document', {
    createElement(tag) {
      return {
        tag,
        click: vi.fn(() => sideEffects.downloads.push(['anchor.click', tag])),
      };
    },
  });
  vi.spyOn(URL, 'createObjectURL').mockImplementation((...args) => {
    sideEffects.downloads.push(['URL.createObjectURL', ...args]);
    return 'blob:https://host.invalid/inactive';
  });

  facade = await createInstrumentedFacade();
});

beforeEach(() => {
  resetObject(sideEffects);
  xfaEntryPointCalls.length = 0;
  pdfiumOpenCalls = 0;
  globalThis.__pdfActiveContentExecuted = 0;
  globalThis.__pdfXfaScriptExecuted = 0;
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('generated security fixture provenance', () => {
  test('contains every required active-content and cap class with matching hashes', () => {
    const provenance = JSON.parse(readFileSync(fixtureUrl('provenance.json'), 'utf8'));
    expect(provenance.synthetic).toBe(true);
    expect(provenance.customerData).toBe(false);
    expect(provenance.generator).toBe('packages/pdfium-wasm/test-fixtures/security/generate.mjs');
    expect(provenance.fixtures).toHaveLength(63);
    for (const record of provenance.fixtures) {
      const bytes = readFileSync(new URL(`../../../${record.path}`, import.meta.url));
      expect(record.bytes).toBe(bytes.length);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(record.sha256);
      expect(record.license).toContain('MIT');
      expect(record.source).toBe(provenance.generator);
      expect(record.notes).toBeTruthy();
    }
  });
});

const ACTIVE_FIXTURES = [
  ['javascript.pdf', ['/OpenAction', '/JavaScript', '/AA', '__pdfActiveContentExecuted']],
  ['launch.pdf', ['/OpenAction', '/Launch', 'security-launch-target.txt']],
  ['uri.pdf', ['/URI', 'https://example.invalid/exfiltrate?pdf=secret']],
  ['embedded-file.pdf', ['/EmbeddedFiles', '/EmbeddedFile', 'not-a-download.txt']],
  ['xfa.pdf', ['/XFA', '__pdfXfaScriptExecuted', 'https://example.invalid/xfa']],
];

describe('active content is inert in real PDFium', () => {
  test.each(ACTIVE_FIXTURES)(
    '%s opens and renders without script, network, navigation, launch, file-write, or XFA side effects',
    (name, requiredConstructs) => {
      const bytes = fixture(name);
      const source = bytes.toString('latin1');
      for (const construct of requiredConstructs) expect(source).toContain(construct);

      const doc = facade.open_document(bytes);
      let observableResults;
      try {
        const pageCount = doc.page_count();
        expect(pageCount).toBe(1);
        const info = doc.page_info(0);
        expect(info.width_pt).toBe(612);
        const rgba = doc.render_tile(0, info.crop_box, 0.25, 0);
        expect(rgba.length).toBe(153 * 198 * 4);
        expect(rgba.some((byte, index) => index % 4 !== 3 && byte !== 255)).toBe(true);
        const text = doc.text_page(0);
        observableResults = JSON.stringify({pageCount, info, text}) + Buffer.from(rgba).toString('latin1');
      } finally {
        doc.free();
      }

      if (name === 'embedded-file.pdf') {
        expect(observableResults).not.toContain('SYNTHETIC ATTACHMENT');
        expect(observableResults).not.toContain('not-a-download.txt');
      }
      expect(globalThis.__pdfActiveContentExecuted).toBe(0);
      expect(globalThis.__pdfXfaScriptExecuted).toBe(0);
      expect(sideEffects.network).toEqual([]);
      expect(sideEffects.navigation).toEqual([]);
      expect(sideEffects.downloads).toEqual([]);
      expect(sideEffects.process).toEqual([]);
      expect(sideEffects.writes).toEqual([]);
      expect(xfaEntryPointCalls).toEqual([]);
    },
  );
});

function expectResourceLimit(operation) {
  let violation;
  try {
    operation();
  } catch (error) {
    violation = error;
  }
  expect(violation, 'operation must reject before allocation/decompression').toBeDefined();
  expect(violation).toBeInstanceOf(RangeError);
  expect(violation).toMatchObject({
    name: 'ResourceLimitError',
    code: 'ResourceLimitExceeded',
  });
  expect(violation.message).toMatch(/^ResourceLimitExceeded: /);
  return violation;
}

function aggregateStageBomb() {
  const final = deflateSync(Buffer.from('q Q\n'));
  const intermediate = Buffer.concat([final, Buffer.alloc(64 * 1024 * 1024 - final.length)]);
  const encoded = deflateSync(intermediate);
  const chunks = [Buffer.from('%PDF-1.7\n', 'latin1')];
  for (let index = 1; index <= 5; index++) {
    chunks.push(
      Buffer.from(`${index} 0 obj\n<< /Length ${encoded.length} /Filter [/FlateDecode /FlateDecode] >>\nstream\n`, 'latin1'),
      encoded,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    );
  }
  return Buffer.concat(chunks);
}

describe('resource limits fail closed with a typed error', () => {
  test('rejects a 200000 x 200000 pt page before rendering', () => {
    const doc = facade.open_document(fixture('huge-page.pdf'));
    try {
      expectResourceLimit(() => doc.page_info(0));
      expectResourceLimit(() => doc.render_tile(0, {x: 0, y: 0, w: 1, h: 1}, 1, 0));
    } finally {
      doc.free();
    }
    expect(sideEffects.network).toEqual([]);
  });

  test('rejects a 64 MiB + 1 byte Flate stream before PDFium opens it', () => {
    const error = expectResourceLimit(() => facade.open_document(fixture('stream-bomb.pdf')));
    expect(error.message).toContain('67108864');
    expect(globalThis.__pdfActiveContentExecuted).toBe(0);
    expect(sideEffects.network).toEqual([]);
  });

  test.each([
    'stream-bomb-indirect-filter.pdf',
    'stream-bomb-escaped-filter.pdf',
    'stream-bomb-comment-dictionary.pdf',
  ])('cannot bypass the Flate cap through equivalent PDF syntax: %s', (name) => {
    const error = expectResourceLimit(() => facade.open_document(fixture(name)));
    expect(error.message).toContain('67108864');
    expect(sideEffects.network).toEqual([]);
  });

  test.each([
    'indirect-length.pdf',
    'forward-indirect-length.pdf',
    'object-stream.pdf',
    'xref-stream.pdf',
    'multiple-filter.pdf',
  ])('keeps valid stream dictionary forms working: %s', (name) => {
    const doc = facade.open_document(fixture(name));
    try {
      expect(doc.page_count()).toBe(1);
      const info = doc.page_info(0);
      expect(info.width_pt).toBe(612);
      const rgba = doc.render_tile(0, info.crop_box, 0.25, 0);
      expect(rgba.length).toBe(153 * 198 * 4);
      expect(rgba.some((byte, index) => index % 4 !== 3 && byte !== 255)).toBe(true);
    } finally {
      doc.free();
    }
  });

  test.each([
    'corrupt-length.pdf',
    'missing-length.pdf',
    'non-number-length-reference.pdf',
    'missing-length-reference.pdf',
    'encrypted-stream.pdf',
  ])('fails closed on inconclusive or encrypted stream syntax: %s', (name) => {
    expect(() => facade.open_document(fixture(name)))
      .toThrow(/^OpenFailed: (?:UnsupportedStreamSyntax: )?/);
  });

  test.each([
    'backward-length-redefined-different.pdf',
    'backward-length-redefined-non-number.pdf',
  ])('rejects backward /Length ambiguity after full inventory: %s', (name) => {
    expect(() => facade.open_document(fixture(name)))
      .toThrow(/^OpenFailed: UnsupportedStreamSyntax: .*ambiguous/);
    expect(pdfiumOpenCalls, 'PDFium must not open a redefined backward length').toBe(0);
  });

  test.each(['duplicate-length-reference.pdf', 'backward-length-redefined-same.pdf'])(
    'opens equivalent raw duplicate definitions: %s',
    (name) => {
      const doc = facade.open_document(fixture(name));
      try {
        expect(doc.page_count()).toBe(1);
      } finally {
        doc.free();
      }
    },
  );

  test('rejects 200001 objects in memory before the engine and within the tolerant wall-clock bound', () => {
    const objects = '1 0 obj null endobj\n'.repeat(200001);
    const bytes = Buffer.from(`%PDF-1.7\n${objects}%%EOF\n`, 'latin1');
    const started = performance.now();
    expectResourceLimit(() => facade.open_document(bytes));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(pdfiumOpenCalls, 'PDFium must not open the object bomb').toBe(0);
  });

  test.each(['deep-reference.pdf', 'xref-chain.pdf'])(
    'rejects the object-graph budget fixture before PDFium opens: %s',
    (name) => {
      expectResourceLimit(() => facade.open_document(fixture(name)));
      expect(pdfiumOpenCalls, 'PDFium must not open an over-budget object graph').toBe(0);
    },
  );

  test.each([
    'stream-bomb-lzw.pdf',
    'stream-bomb-runlength.pdf',
    'stacked-filters.pdf',
    'stacked-flate-bomb.pdf',
    'image-huge.pdf',
  ])('rejects every codec expansion before the engine within the tolerant wall-clock bound: %s', (name) => {
    const started = performance.now();
    expectResourceLimit(() => facade.open_document(fixture(name)));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(pdfiumOpenCalls, 'PDFium must not open a codec bomb').toBe(0);
  });

  test('fails closed on /Crypt before PDFium opens', () => {
    expect(() => facade.open_document(fixture('crypt-filter.pdf')))
      .toThrow(/^OpenFailed: UnsupportedStreamSyntax: .*Crypt/);
    expect(pdfiumOpenCalls, 'PDFium must not open an encrypted stream pipeline').toBe(0);
  });

  test('opens and renders a valid small inline image', () => {
    const doc = facade.open_document(fixture('inline-valid.pdf'));
    try {
      expect(doc.page_count()).toBe(1);
      const info = doc.page_info(0);
      const rgba = doc.render_tile(0, info.crop_box, 0.25, 0);
      expect(rgba.some((byte, index) => index % 4 !== 3 && byte !== 255)).toBe(true);
    } finally {
      doc.free();
    }
  });

  test.each([
    'inline-decode.pdf',
    'inline-space-ei.pdf',
    'inline-filtered-fake-ei.pdf',
    'inline-filtered-fake-ei-parms.pdf',
  ])(
    'opens valid inline Decode, space-EI, and deterministic filtered-EI forms: %s',
    (name) => {
      const doc = facade.open_document(fixture(name));
      try {
        expect(doc.page_count()).toBe(1);
      } finally {
        doc.free();
      }
    },
  );

  test.each(['repeated-filter.pdf', 'diamond-filter.pdf', 'repeated-image-dimensions.pdf'])(
    'opens repeated and diamond-shaped indirect references: %s',
    (name) => {
      const doc = facade.open_document(fixture(name));
      try {
        expect(doc.page_count()).toBe(1);
      } finally {
        doc.free();
      }
    },
  );

  test('counts the valid ObjStm header pair boundary and opens its document', () => {
    const doc = facade.open_document(fixture('object-stream.pdf'));
    try {
      expect(doc.page_count()).toBe(1);
    } finally {
      doc.free();
    }
  });

  test('opens and renders a content stream whose Length and Filter are ObjStm members', () => {
    const doc = facade.open_document(fixture('object-stream-member-dictionary.pdf'));
    try {
      expect(doc.page_count()).toBe(1);
      const info = doc.page_info(0);
      const rgba = doc.render_tile(0, info.crop_box, 0.25, 0);
      expect(rgba.some((byte, index) => index % 4 !== 3 && byte !== 255)).toBe(true);
    } finally {
      doc.free();
    }
  });

  test.each(['object-stream-extra-pair.pdf', 'object-stream-offset-past-end.pdf'])(
    'fails closed on invalid ObjStm member headers before PDFium: %s',
    (name) => {
      expect(() => facade.open_document(fixture(name))).toThrow(/^OpenFailed: /);
      expect(pdfiumOpenCalls, 'PDFium must not open invalid packed members').toBe(0);
    },
  );

  test('opens a valid independently packed LZW EarlyChange zero stream', () => {
    const doc = facade.open_document(fixture('early-change-zero.pdf'));
    try {
      expect(doc.page_count()).toBe(1);
    } finally {
      doc.free();
    }
  });

  test.each([
    'inline-bomb-flate.pdf',
    'inline-bomb-lzw.pdf',
    'inline-bomb-runlength.pdf',
    'inline-predictor-bomb.pdf',
    'object-stream-bomb.pdf',
    'device-n-too-many.pdf',
    'composed-reference-depth.pdf',
    'xref-indirect-type.pdf',
  ])('rejects nested object/image expansion before PDFium within the tolerant wall-clock bound: %s', (name) => {
    const started = performance.now();
    expectResourceLimit(() => facade.open_document(fixture(name)));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(pdfiumOpenCalls, 'PDFium must not open nested object/image expansion').toBe(0);
  });

  test.each([
    'jpx-unsupported.pdf',
    'jbig2-unsupported.pdf',
    'ccitt-unsupported.pdf',
    'inline-dct.pdf',
    'dct-mismatch.pdf',
    'inline-missing-ei.pdf',
  ])('fails closed on unsupported or inconclusive image syntax before PDFium: %s', (name) => {
    expect(() => facade.open_document(fixture(name))).toThrow(/^OpenFailed: /);
    expect(pdfiumOpenCalls, 'PDFium must not open unsupported image syntax').toBe(0);
  });

  test('rejects aggregate intermediate expansion with tiny final streams before PDFium', () => {
    expectResourceLimit(() => facade.open_document(aggregateStageBomb()));
    expect(pdfiumOpenCalls, 'PDFium must not open an intermediate aggregate bomb').toBe(0);
  });

  test('rejects quadratic apparent object headers within the preflight work budget', () => {
    // Identical to generate.mjs optional quadraticHeaders() output, constructed
    // in memory so a 15 MiB denial-of-service artifact never enters git.
    const fragment = Buffer.from('1 0 obj (', 'latin1');
    const bytes = Buffer.alloc(15 * 1024 * 1024);
    for (let offset = 0; offset < bytes.length; offset += fragment.length) {
      fragment.copy(bytes, offset, 0, Math.min(fragment.length, bytes.length - offset));
    }
    const started = performance.now();
    expect(() => facade.open_document(bytes))
      .toThrow(/^OpenFailed: /);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs, `preflight took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(5000);
    expect(pdfiumOpenCalls, 'PDFium must not open the hostile input').toBe(0);
  });

  test('rejects container nesting before stack exhaustion', () => {
    expect(() => facade.open_document(fixture('deep-nesting.pdf')))
      .toThrow(/^OpenFailed: UnsupportedStreamSyntax: .*nesting/);
    expect(pdfiumOpenCalls, 'PDFium must not open the deeply nested input').toBe(0);
  });

  test('fails closed when preflight cannot fully decode a Flate stream', () => {
    const bytes = fixture('stream-bomb.pdf');
    const dataStart = bytes.indexOf(Buffer.from('stream\n')) + 'stream\n'.length;
    bytes[dataStart] ^= 0xff;
    expect(() => facade.open_document(bytes)).toThrow(/^OpenFailed: /);
    expect(sideEffects.network).toEqual([]);
  });
});
