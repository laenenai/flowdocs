// Browser-safe resource checks performed before PDFium sees untrusted bytes.
// Pako emits 64 KiB chunks through onData, so an over-budget Flate stream is
// rejected without materializing its decoded representation in JavaScript.
import pako from 'pako';

export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;
export const MAX_DECODED_STREAM_BYTES = 64 * 1024 * 1024;
export const MAX_DECODED_DOCUMENT_BYTES = 256 * 1024 * 1024;

export class ResourceLimitError extends RangeError {
  constructor(detail) {
    super(`ResourceLimitExceeded: ${detail}`);
    this.name = 'ResourceLimitError';
    this.code = 'ResourceLimitExceeded';
  }
}

const latin1 = new TextDecoder('latin1');
const FLATE = new Set(['FlateDecode', 'Fl']);

function isDelimiter(character) {
  return character === undefined || !/[A-Za-z0-9_]/.test(character);
}

function dictionaryStart(source, streamKeyword) {
  let nested = 0;
  for (let index = streamKeyword - 1; index >= 1; index--) {
    if (source[index] === '>' && source[index - 1] === '>') {
      nested++;
      index--;
    } else if (source[index] === '<' && source[index - 1] === '<') {
      if (nested === 0) return index - 1;
      nested--;
      if (nested === 0) return index - 1;
      index--;
    }
  }
  return -1;
}

function filtersIn(dictionary) {
  const match = /\/Filter\s*(\[[\s\S]*?\]|\/[A-Za-z0-9]+)/.exec(dictionary);
  if (match === null) return [];
  return Array.from(match[1].matchAll(/\/([A-Za-z0-9]+)/g), (entry) => entry[1]);
}

function directLength(dictionary) {
  const match = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictionary);
  if (match === null) return null;
  const length = Number(match[1]);
  return Number.isSafeInteger(length) ? length : null;
}

function endOfStream(source, dataStart, dictionary) {
  const declared = directLength(dictionary);
  if (declared !== null && dataStart + declared <= source.length) {
    let trailer = dataStart + declared;
    while (source[trailer] === '\r' || source[trailer] === '\n') trailer++;
    if (source.startsWith('endstream', trailer)) return dataStart + declared;
  }
  const marker = source.indexOf('endstream', dataStart);
  return marker === -1 ? source.length : marker;
}

function decodedFlateSize(compressed) {
  let decoded = 0;
  const inflater = new pako.Inflate({chunkSize: 64 * 1024});
  inflater.onData = (chunk) => {
    decoded += chunk.byteLength;
    if (decoded > MAX_DECODED_STREAM_BYTES) {
      throw new ResourceLimitError(
        `decoded stream exceeds ${MAX_DECODED_STREAM_BYTES} bytes`,
      );
    }
  };
  const completed = inflater.push(compressed, true);
  if (!completed || inflater.err !== 0 || !inflater.ended) {
    throw new Error(inflater.msg || 'invalid or incomplete Flate stream');
  }
  return decoded;
}

/**
 * Bounds Flate streams in the original PDF byte syntax. Multi-codec and
 * image-codec streams remain PDFium's responsibility; their residual risk is
 * documented in PDF_WASM_THREAT_MODEL.md rather than presented as covered here.
 */
export function checkDecodedStreamLimits(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new ResourceLimitError(`PDF input exceeds ${MAX_DOCUMENT_BYTES} bytes`);
  }

  // windows-1252 has exactly one JavaScript code unit per input byte, so these
  // string offsets are also offsets into the original Uint8Array.
  const source = latin1.decode(bytes);
  let cursor = 0;
  let documentDecodedBytes = 0;
  while (cursor < source.length) {
    const keyword = source.indexOf('stream', cursor);
    if (keyword === -1) break;
    if (!isDelimiter(source[keyword - 1])) {
      cursor = keyword + 6;
      continue;
    }
    let dataStart = keyword + 6;
    if (source.startsWith('\r\n', dataStart)) dataStart += 2;
    else if (source[dataStart] === '\n' || source[dataStart] === '\r') dataStart++;
    else {
      cursor = keyword + 6;
      continue;
    }
    const dictionaryAt = dictionaryStart(source, keyword);
    if (dictionaryAt === -1) {
      cursor = dataStart;
      continue;
    }
    const dictionary = source.slice(dictionaryAt, keyword);
    const dataEnd = endOfStream(source, dataStart, dictionary);
    const filters = filtersIn(dictionary);
    if (filters.length === 1 && FLATE.has(filters[0])) {
      // Any invalid or truncated stream fails closed in the glue as OpenFailed.
      // Silently skipping validation would let a bomb hide behind a fake
      // `endstream` marker or another preflight/parser differential.
      const decoded = decodedFlateSize(bytes.subarray(dataStart, dataEnd));
      documentDecodedBytes += decoded;
    } else if (filters.length === 0) {
      documentDecodedBytes += dataEnd - dataStart;
    }
    if (documentDecodedBytes > MAX_DECODED_DOCUMENT_BYTES) {
      throw new ResourceLimitError(
        `decoded document streams exceed ${MAX_DECODED_DOCUMENT_BYTES} bytes`,
      );
    }
    cursor = dataEnd + 9;
  }
}
