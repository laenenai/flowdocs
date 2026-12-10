// Browser-safe resource checks performed before PDFium sees untrusted bytes.
// A conservative single-pass tokenizer inventories stream dictionaries and
// resolves references without rescanning suffixes. Pako emits 64 KiB chunks,
// so over-budget Flate output never materializes in JavaScript.
import pako from 'pako';
import {
  DecodeError,
  MAX_IMAGE_PIXELS,
  ResourceLimitError,
  accountImageXObject,
  decodeAscii85Bounded,
  decodeAsciiHexBounded,
  decodeFlateBounded,
  decodeLzwBounded,
  decodeRunLengthBounded,
} from './decoders.mjs';

export {MAX_IMAGE_PIXELS, ResourceLimitError};

export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;
export const MAX_DECODED_STREAM_BYTES = 64 * 1024 * 1024;
export const MAX_DECODED_DOCUMENT_BYTES = 256 * 1024 * 1024;
export const MAX_OBJECTS = 200_000;
export const MAX_REFERENCE_DEPTH = 64;
export const MAX_XREF_SECTIONS = 4_096;
export const MAX_STREAMS = 100_000;
export const MAX_TOKENS = 1_000_000;
export const MAX_NESTING_DEPTH = 64;

const MAX_SCAN_WORK = 64 * 1024 * 1024;

export class UnsupportedStreamSyntaxError extends Error {
  constructor(detail) {
    super(detail);
    this.name = 'UnsupportedStreamSyntaxError';
    this.code = 'UnsupportedStreamSyntax';
  }
}

const latin1 = new TextDecoder('latin1');
const FLATE = new Set(['FlateDecode', 'Fl']);
const LZW = new Set(['LZWDecode', 'LZW']);
const RUN_LENGTH = new Set(['RunLengthDecode', 'RL']);
const ASCII_HEX = new Set(['ASCIIHexDecode', 'AHx']);
const ASCII_85 = new Set(['ASCII85Decode', 'A85']);
const IMAGE_CODECS = new Map([
  ['DCTDecode', 'DCT'], ['DCT', 'DCT'],
  ['JPXDecode', 'JPX'],
  ['JBIG2Decode', 'JBIG2'],
  ['CCITTFaxDecode', 'CCITT'], ['CCF', 'CCITT'],
]);
const WHITESPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMITERS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);
const HEX = /^[0-9A-Fa-f]$/;

function fail(message) {
  throw new UnsupportedStreamSyntaxError(message);
}

function referenceKey(number, generation) {
  return `${number} ${generation}`;
}

class Parser {
  constructor(source, objects) {
    this.source = source;
    this.position = 0;
    this.objects = objects;
    this.tokens = 0;
    this.work = 0;
    this.maxReferenceDepth = 0;
  }

  spend(amount) {
    this.work += amount;
    if (!Number.isSafeInteger(this.work) || amount < 0 || this.work > MAX_SCAN_WORK) {
      throw new ResourceLimitError(`PDF token/scan work exceeds ${MAX_SCAN_WORK} units`);
    }
  }

  advance() {
    this.spend(1);
    return this.source[this.position++];
  }

  advanceTo(target) {
    if (!Number.isSafeInteger(target) || target < this.position || target > this.source.length) {
      fail('invalid forward parser cursor');
    }
    this.spend(target - this.position);
    this.position = target;
  }

  skipIgnored() {
    for (;;) {
      while (this.position < this.source.length && WHITESPACE.has(this.source.charCodeAt(this.position))) {
        this.advance();
      }
      if (this.source[this.position] !== '%') return;
      while (this.position < this.source.length) {
        const character = this.advance();
        if (character === '\r' || character === '\n') break;
      }
    }
  }

  nextToken() {
    this.tokens++;
    if (this.tokens > MAX_TOKENS) {
      throw new ResourceLimitError(`PDF token count exceeds ${MAX_TOKENS}`);
    }
    this.skipIgnored();
    if (this.position >= this.source.length) return null;
    const start = this.position;
    const character = this.advance();
    if (character === '/') return this.name(start);
    if (character === '(') return this.literalString(start);
    if (character === '<') {
      if (this.source[this.position] === '<') {
        this.advance();
        return {type: 'dictStart', start, end: this.position};
      }
      return this.hexString(start);
    }
    if (character === '>' && this.source[this.position] === '>') {
      this.advance();
      return {type: 'dictEnd', start, end: this.position};
    }
    if (character === '[') return {type: 'arrayStart', start, end: this.position};
    if (character === ']') return {type: 'arrayEnd', start, end: this.position};
    if (DELIMITERS.has(character)) {
      return {type: 'delimiter', value: character, start, end: this.position};
    }

    while (this.position < this.source.length) {
      const byte = this.source.charCodeAt(this.position);
      if (WHITESPACE.has(byte) || DELIMITERS.has(this.source[this.position])) break;
      this.advance();
    }
    const value = this.source.slice(start, this.position);
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) {
      return {type: 'number', value: Number(value), start, end: this.position};
    }
    return {type: 'keyword', value, start, end: this.position};
  }

  name(start) {
    let value = '';
    while (this.position < this.source.length) {
      const character = this.source[this.position];
      const byte = this.source.charCodeAt(this.position);
      if (WHITESPACE.has(byte) || DELIMITERS.has(character)) break;
      if (character === '#') {
        const high = this.source[this.position + 1];
        const low = this.source[this.position + 2];
        if (!HEX.test(high ?? '') || !HEX.test(low ?? '')) {
          fail(`invalid escaped PDF name at byte ${this.position}`);
        }
        value += String.fromCharCode(Number.parseInt(`${high}${low}`, 16));
        this.advanceTo(this.position + 3);
      } else {
        value += this.advance();
      }
    }
    if (this.position === start + 1) fail(`empty PDF name at byte ${start}`);
    return {type: 'name', value, start, end: this.position};
  }

  literalString(start) {
    let depth = 1;
    while (this.position < this.source.length) {
      const character = this.advance();
      if (character === '\\') {
        if (this.position >= this.source.length) break;
        const escaped = this.advance();
        if (escaped === '\r' && this.source[this.position] === '\n') this.advance();
        else if (/[0-7]/.test(escaped)) {
          let digits = 1;
          while (digits < 3 && /[0-7]/.test(this.source[this.position] ?? '')) {
            this.advance();
            digits++;
          }
        }
      } else if (character === '(') {
        depth++;
      } else if (character === ')') {
        depth--;
        if (depth === 0) return {type: 'string', start, end: this.position};
      }
    }
    return fail(`unterminated literal string at byte ${start}`);
  }

  hexString(start) {
    while (this.position < this.source.length) {
      const character = this.advance();
      const byte = character.charCodeAt(0);
      if (character === '>') return {type: 'hexString', start, end: this.position};
      if (WHITESPACE.has(byte)) continue;
      if (!HEX.test(character)) fail(`invalid hexadecimal string at byte ${start}`);
    }
    return fail(`unterminated hexadecimal string at byte ${start}`);
  }

  parseValue(depth = 0) {
    if (depth > MAX_NESTING_DEPTH) {
      fail(`PDF container nesting exceeds ${MAX_NESTING_DEPTH}`);
    }
    const token = this.nextToken();
    if (token === null) fail('unexpected end of PDF while reading an object value');
    switch (token.type) {
      case 'arrayStart': {
        const values = [];
        for (;;) {
          const afterValue = this.position;
          const next = this.nextToken();
          if (next === null) fail(`unterminated array at byte ${token.start}`);
          if (next.type === 'arrayEnd') return {type: 'array', values};
          this.position = afterValue;
          values.push(this.parseValue(depth + 1));
        }
      }
      case 'dictStart': {
        const entries = new Map();
        for (;;) {
          const key = this.nextToken();
          if (key === null) fail(`unterminated dictionary at byte ${token.start}`);
          if (key.type === 'dictEnd') return {type: 'dict', entries};
          if (key.type !== 'name') fail(`dictionary key is not a name at byte ${key.start}`);
          if (entries.has(key.value)) fail(`duplicate dictionary key /${key.value}`);
          entries.set(key.value, this.parseValue(depth + 1));
        }
      }
      case 'number': {
        if (!Number.isSafeInteger(token.value) || token.value < 0) return token;
        const afterNumber = this.position;
        const generation = this.nextToken();
        if (
          generation?.type === 'number' &&
          Number.isSafeInteger(generation.value) &&
          generation.value >= 0
        ) {
          const reference = this.nextToken();
          if (reference?.type === 'keyword' && reference.value === 'R') {
            return {type: 'reference', number: token.value, generation: generation.value};
          }
        }
        this.position = afterNumber;
        return token;
      }
      default:
        return token;
    }
  }

  objectHeader(first = null) {
    const start = this.position;
    const number = first ?? this.nextToken();
    if (number?.type !== 'number' || !Number.isSafeInteger(number.value) || number.value < 0) {
      this.position = start;
      return null;
    }
    const generation = this.nextToken();
    const keyword = this.nextToken();
    if (
      generation?.type !== 'number' ||
      !Number.isSafeInteger(generation.value) ||
      generation.value < 0 ||
      keyword?.type !== 'keyword' ||
      keyword.value !== 'obj'
    ) {
      this.position = start;
      return null;
    }
    return {number: number.value, generation: generation.value, start: number.start};
  }

  definition(reference, optional = false) {
    const key = referenceKey(reference.number, reference.generation);
    const definitions = this.objects.get(key);
    if (definitions === undefined) {
      if (optional) return undefined;
      return fail(`indirect object ${key} is missing`);
    }
    if (definitions.length !== 1) fail(`indirect object ${key} is ambiguous`);
    return definitions[0].value;
  }

  resolveLength(value, optional = false) {
    let resolved = value;
    const visited = new Set();
    while (resolved?.type === 'reference') {
      const key = referenceKey(resolved.number, resolved.generation);
      if (visited.has(key)) fail(`cyclic stream length reference ${key}`);
      if (visited.size >= MAX_REFERENCE_DEPTH) {
        throw new ResourceLimitError(
          `stream /Length reference depth exceeds ${MAX_REFERENCE_DEPTH}`,
        );
      }
      visited.add(key);
      this.maxReferenceDepth = Math.max(this.maxReferenceDepth, visited.size);
      resolved = this.definition(resolved, optional);
      if (resolved === undefined) return null;
    }
    if (
      resolved?.type !== 'number' ||
      !Number.isSafeInteger(resolved.value) ||
      resolved.value < 0
    ) {
      fail('stream /Length is not a non-negative safe integer');
    }
    return resolved.value;
  }

  exactStream(dataStart, length, number, lengthValue) {
    const dataEnd = dataStart + length;
    if (!Number.isSafeInteger(dataEnd) || dataEnd > this.source.length) {
      fail(`stream object ${number} extends beyond the PDF input`);
    }
    let endstreamAt = dataEnd;
    if (this.source.startsWith('\r\n', endstreamAt)) endstreamAt += 2;
    else if (this.source[endstreamAt] === '\n' || this.source[endstreamAt] === '\r') endstreamAt++;
    if (!this.source.startsWith('endstream', endstreamAt)) {
      fail(`stream object ${number} length does not reach endstream`);
    }
    this.advanceTo(endstreamAt + 'endstream'.length);
    const end = this.nextToken();
    if (end?.type !== 'keyword' || end.value !== 'endobj') {
      fail(`stream object ${number} has no endobj after endstream`);
    }
    return {dataStart, dataEnd, endstreamAt, lengthValue};
  }

  forwardStream(dataStart, number) {
    // A forward /Length needs a provisional boundary so discovery can reach its
    // definition. The cursor never returns to an earlier byte; final validation
    // compares the declared length with this exact endstream/endobj candidate.
    while (this.position < this.source.length) {
      const marker = this.source.indexOf('endstream', this.position);
      if (marker === -1) {
        this.advanceTo(this.source.length);
        return fail(`stream object ${number} has an unresolvable forward /Length`);
      }
      this.advanceTo(marker + 'endstream'.length);
      const end = this.nextToken();
      if (end?.type === 'keyword' && end.value === 'endobj') {
        return {dataStart, dataEnd: marker, endstreamAt: marker};
      }
      // If this was not endstream/endobj, continue after tokens already seen;
      // no suffix (including this marker) is scanned a second time.
    }
    return fail(`stream object ${number} has no endstream`);
  }

  readObject(header) {
    const value = this.parseValue();
    const following = this.nextToken();
    if (following?.type !== 'keyword') fail(`object ${header.number} has no endobj or stream`);
    if (following.value === 'endobj') return {value, stream: null};
    if (following.value !== 'stream') return fail(`object ${header.number} has an invalid trailer`);
    if (value.type !== 'dict') fail(`stream object ${header.number} has no direct dictionary`);

    // `stream` must be followed immediately by LF, CR, or CRLF (ISO 32000).
    let dataStart = following.end;
    if (this.source.startsWith('\r\n', dataStart)) dataStart += 2;
    else if (this.source[dataStart] === '\n' || this.source[dataStart] === '\r') dataStart++;
    else return fail(`stream object ${header.number} has no end-of-line after stream`);

    const lengthValue = value.entries.get('Length');
    if (lengthValue === undefined) fail(`stream object ${header.number} has no /Length`);
    const length = this.resolveLength(lengthValue, true);
    if (length !== null) {
      return {value, stream: this.exactStream(dataStart, length, header.number, lengthValue)};
    }
    return {value, stream: {...this.forwardStream(dataStart, header.number), lengthValue}};
  }
}

function inventory(source) {
  const objects = new Map();
  const streams = [];
  const parser = new Parser(source, objects);
  let encrypted = false;
  let objectCount = 0;
  let xrefSectionCount = 0;
  let conventionalXrefOpen = false;

  while (parser.position < source.length) {
    const tokenPosition = parser.position;
    const token = parser.nextToken();
    if (token === null) break;
    if (token.type === 'keyword' && token.value === 'xref') {
      xrefSectionCount++;
      conventionalXrefOpen = true;
      if (xrefSectionCount > MAX_XREF_SECTIONS) {
        throw new ResourceLimitError(`PDF xref section count exceeds ${MAX_XREF_SECTIONS}`);
      }
      continue;
    }
    if (token.type === 'keyword' && token.value === 'trailer') {
      if (!conventionalXrefOpen) xrefSectionCount++;
      conventionalXrefOpen = false;
      if (xrefSectionCount > MAX_XREF_SECTIONS) {
        throw new ResourceLimitError(`PDF xref section count exceeds ${MAX_XREF_SECTIONS}`);
      }
      const trailer = parser.parseValue();
      if (trailer.type !== 'dict') fail('trailer is not a dictionary');
      if (trailer.entries.has('Encrypt')) encrypted = true;
      continue;
    }

    const header = token.type === 'number' ? parser.objectHeader(token) : null;
    if (header === null) {
      parser.position = tokenPosition;
      parser.nextToken();
      continue;
    }
    const parsed = parser.readObject(header);
    objectCount++;
    if (objectCount > MAX_OBJECTS) {
      throw new ResourceLimitError(`PDF object count exceeds ${MAX_OBJECTS}`);
    }
    const key = referenceKey(header.number, header.generation);
    const definitions = objects.get(key) ?? [];
    definitions.push(parsed);
    objects.set(key, definitions);
    if (parsed.value.type === 'dict' && parsed.value.entries.has('Encrypt')) encrypted = true;
    if (
      parsed.value.type === 'dict' &&
      parsed.value.entries.get('Type')?.type === 'name' &&
      parsed.value.entries.get('Type').value === 'XRef'
    ) {
      xrefSectionCount++;
      if (xrefSectionCount > MAX_XREF_SECTIONS) {
        throw new ResourceLimitError(`PDF xref section count exceeds ${MAX_XREF_SECTIONS}`);
      }
    }
    if (parsed.stream !== null) {
      streams.push({number: header.number, ...parsed.stream, dictionary: parsed.value});
      if (streams.length > MAX_STREAMS) fail(`PDF stream count exceeds ${MAX_STREAMS}`);
    }
  }

  // Revalidate every /Length after the complete inventory. Backward references
  // must not bypass ambiguity checks merely because their first value was known
  // early enough to establish a provisional exact boundary.
  for (const stream of streams) {
    const length = parser.resolveLength(stream.lengthValue);
    const dataEnd = stream.dataStart + length;
    if (!Number.isSafeInteger(dataEnd) || dataEnd > source.length) {
      fail(`stream object ${stream.number} extends beyond the PDF input`);
    }
    let endstreamAt = dataEnd;
    if (source.startsWith('\r\n', endstreamAt)) endstreamAt += 2;
    else if (source[endstreamAt] === '\n' || source[endstreamAt] === '\r') endstreamAt++;
    if (endstreamAt !== stream.endstreamAt || !source.startsWith('endstream', endstreamAt)) {
      fail(`stream object ${stream.number} /Length disagrees with its inventoried boundary`);
    }
    stream.dataEnd = dataEnd;
  }
  if (encrypted) fail('encrypted streams are unsupported');
  return {
    objects,
    streams,
    objectCount,
    maxReferenceDepth: parser.maxReferenceDepth,
    xrefSectionCount,
  };
}

function resolveObject(value, objects, visited = new Set()) {
  let resolved = value;
  while (resolved?.type === 'reference') {
    const key = referenceKey(resolved.number, resolved.generation);
    if (visited.has(key)) fail(`cyclic indirect object reference ${key}`);
    if (visited.size >= MAX_REFERENCE_DEPTH) {
      throw new ResourceLimitError(
        `indirect object reference depth exceeds ${MAX_REFERENCE_DEPTH}`,
      );
    }
    visited.add(key);
    const definitions = objects.get(key);
    if (definitions === undefined) fail(`referenced indirect object ${key} is missing`);
    if (definitions.length !== 1) fail(`referenced indirect object ${key} is ambiguous`);
    resolved = definitions[0].value;
  }
  return resolved;
}

function filtersIn(dictionary, objects) {
  const filter = dictionary.entries.get('Filter');
  if (filter === undefined) return [];
  const resolved = resolveObject(filter, objects);
  const values = resolved.type === 'array' ? resolved.values : [resolved];
  return values.map((value) => {
    const name = resolveObject(value, objects);
    if (name.type !== 'name') fail('stream /Filter is not a name or an array of names');
    return name.value;
  });
}

function decodedStreamSize(compressed, stream, filters, objects) {
  const resolve = (value) => resolveObject(value, objects);
  const subtype = stream.dictionary.entries.get('Subtype');
  const isImage = subtype !== undefined && resolve(subtype)?.value === 'Image';
  const imageBytes = isImage
    ? accountImageXObject(stream.dictionary, {resolve}).decodedBytes
    : 0;
  let decoded = compressed;
  for (let index = 0; index < filters.length; index++) {
    const filter = filters[index];
    if (filter === 'Crypt') fail('/Crypt streams are unsupported');
    if (IMAGE_CODECS.has(filter)) {
      if (index !== filters.length - 1) fail('an image codec must end the filter pipeline');
      return accountImageXObject(stream.dictionary, {resolve}).decodedBytes;
    }
    if (FLATE.has(filter)) decoded = decodeFlateBounded(decoded, MAX_DECODED_STREAM_BYTES, pako);
    else if (LZW.has(filter)) decoded = decodeLzwBounded(decoded, MAX_DECODED_STREAM_BYTES);
    else if (RUN_LENGTH.has(filter)) decoded = decodeRunLengthBounded(decoded, MAX_DECODED_STREAM_BYTES);
    else if (ASCII_HEX.has(filter)) decoded = decodeAsciiHexBounded(decoded, MAX_DECODED_STREAM_BYTES);
    else if (ASCII_85.has(filter)) decoded = decodeAscii85Bounded(decoded, MAX_DECODED_STREAM_BYTES);
    else fail(`unsupported stream filter /${filter}`);
  }
  return Math.max(decoded.byteLength, imageBytes);
}

/**
 * Applies every supported filter left to right with bounded output, accounts
 * image codecs from dimensions, and rejects unknown or encrypted pipelines.
 * Accepted decoded streams are deliberately decoded again by PDFium.
 */
export function checkDecodedStreamLimits(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new ResourceLimitError(`PDF input exceeds ${MAX_DOCUMENT_BYTES} bytes`);
  }

  try {
    // One code unit per input byte keeps token offsets equal to byte offsets.
    const source = latin1.decode(bytes);
    const {objects, streams} = inventory(source);
    let documentDecodedBytes = 0;
    for (const stream of streams) {
      const filters = filtersIn(stream.dictionary, objects);
      const accounted = decodedStreamSize(
        bytes.subarray(stream.dataStart, stream.dataEnd),
        stream,
        filters,
        objects,
      );
      documentDecodedBytes += accounted;
      if (documentDecodedBytes > MAX_DECODED_DOCUMENT_BYTES) {
        throw new ResourceLimitError(
          `decoded document streams exceed ${MAX_DECODED_DOCUMENT_BYTES} bytes`,
        );
      }
    }
  } catch (error) {
    if (error instanceof ResourceLimitError || error instanceof UnsupportedStreamSyntaxError) {
      throw error;
    }
    if (error instanceof DecodeError) {
      throw new UnsupportedStreamSyntaxError(error.message);
    }
    if (error instanceof RangeError) {
      throw new UnsupportedStreamSyntaxError(
        `PDF nesting depth exceeded parser capacity: ${error.message}`,
      );
    }
    throw new UnsupportedStreamSyntaxError(
      `PDF preflight could not inventory the input: ${error?.message ?? String(error)}`,
    );
  }
}
