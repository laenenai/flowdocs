// Browser-safe resource checks performed before PDFium sees untrusted bytes.
// A conservative single-pass tokenizer inventories stream dictionaries and
// resolves references without rescanning suffixes. Pako emits 64 KiB chunks,
// so over-budget Flate output never materializes in JavaScript.
import pako from 'pako';
import {
  DecodeError,
  MAX_IMAGE_PIXELS,
  ResourceLimitError,
  accountDctImage,
  accountImageXObject,
  applyPredictorBounded,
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
// Xref streams are metadata, not page content. Keep their preflight decode
// budget far below the document aggregate so a /Prev chain cannot spend the
// worker deadline expanding tables before the main stream loop accounts them.
export const MAX_XREF_DECODED_BYTES = 16 * 1024 * 1024;
const MAX_XREF_FIELD_BYTES = 8;
const MAX_XREF_ROW_BYTES = 32;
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

export class UnsupportedStreamFilterError extends Error {
  constructor(detail) {
    super(detail);
    this.name = 'UnsupportedStreamFilterError';
    this.code = 'UnsupportedStreamFilter';
  }
}

const latin1 = new TextDecoder('latin1');
const FLATE = new Set(['FlateDecode', 'Fl']);
const LZW = new Set(['LZWDecode', 'LZW']);
const RUN_LENGTH = new Set(['RunLengthDecode', 'RL']);
const ASCII_HEX = new Set(['ASCIIHexDecode', 'AHx']);
const ASCII_85 = new Set(['ASCII85Decode', 'A85']);
const IMAGE_CODECS = new Set(['DCTDecode', 'DCT']);
const UNSUPPORTED_IMAGE_CODECS = new Set([
  'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode', 'CCF',
]);
const WHITESPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMITERS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);
const HEX = /^[0-9A-Fa-f]$/;

function fail(message) {
  throw new UnsupportedStreamSyntaxError(message);
}

function failFilter(message) {
  throw new UnsupportedStreamFilterError(message);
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
    return definitionValue(definitions[0], this.objects);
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

function inventory(source, bytes) {
  const objects = new Map();
  const streams = [];
  const parser = new Parser(source, objects);
  let encrypted = false;
  let objectCount = 0;
  let xrefSectionCount = 0;
  let conventionalXrefOpen = false;
  const duplicateBudget = {bytes: 0};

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
    parsed.number = header.number;
    parsed.generation = header.generation;
    parsed.rawOffset = header.start;
    objectCount++;
    if (objectCount > MAX_OBJECTS) {
      throw new ResourceLimitError(`PDF object count exceeds ${MAX_OBJECTS}`);
    }
    const key = referenceKey(header.number, header.generation);
    const definitions = objects.get(key) ?? [];
    definitions.push(parsed);
    objects.set(key, definitions);
    if (parsed.value.type === 'dict' && parsed.value.entries.has('Encrypt')) encrypted = true;
    if (parsed.stream !== null) {
      streams.push({
        number: header.number,
        generation: header.generation,
        rawOffset: header.start,
        ...parsed.stream,
        dictionary: parsed.value,
      });
      if (streams.length > MAX_STREAMS) fail(`PDF stream count exceeds ${MAX_STREAMS}`);
    }
  }

  const xrefBudget = {bytes: 0};
  const xrefEntries = xrefPrecedence(
    source,
    bytes,
    objects,
    streams,
    duplicateBudget,
    xrefBudget,
  );
  if (xrefEntries === null) dedupeRawDefinitions(objects, source, duplicateBudget);

  for (const definitions of objects.values()) {
    for (const definition of definitions) {
      if (definition.stream === null) continue;
      const type = definition.value.entries.get('Type');
      const resolvedType = type === undefined ? undefined : resolveObject(type, objects);
      if (resolvedType?.type === 'name' && resolvedType.value === 'XRef') {
        xrefSectionCount++;
        if (xrefSectionCount > MAX_XREF_SECTIONS) {
          throw new ResourceLimitError(`PDF xref section count exceeds ${MAX_XREF_SECTIONS}`);
        }
      }
    }
  }
  if (encrypted) fail('encrypted streams are unsupported');
  return {
    objects,
    streams,
    objectCount,
    maxReferenceDepth: parser.maxReferenceDepth,
    xrefSectionCount,
    duplicateBudget,
    xrefEntries,
    xrefDecodedBytes: xrefBudget.bytes,
  };
}

function definitionValue(definition, objects) {
  if (definition.lazy !== undefined) {
    const source = latin1.decode(definition.lazy.bytes);
    const parser = new Parser(source, objects);
    const value = parser.parseValue();
    parser.skipIgnored();
    if (parser.position !== source.length) {
      fail('object stream member does not consume its declared offsets');
    }
    definition.value = value;
  }
  return definition.value;
}

function spendDuplicateWork(budget, amount = 1) {
  budget.bytes += amount;
  if (!Number.isSafeInteger(budget.bytes) || budget.bytes > MAX_SCAN_WORK) {
    throw new ResourceLimitError(`duplicate object comparison exceeds ${MAX_SCAN_WORK} bytes`);
  }
}

function bytesHex(bytes) {
  let result = '';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  return result;
}

function canonicalLiteralString(source, budget) {
  const bytes = [];
  const escapes = {n: 10, r: 13, t: 9, b: 8, f: 12};
  for (let index = 0; index < source.length; index++) {
    spendDuplicateWork(budget);
    let character = source[index];
    if (character === '\r') {
      if (source[index + 1] === '\n') index++;
      bytes.push(10);
      continue;
    }
    if (character !== '\\') {
      bytes.push(character.charCodeAt(0));
      continue;
    }
    character = source[++index];
    if (character === '\r' || character === '\n') {
      if (character === '\r' && source[index + 1] === '\n') index++;
      continue;
    }
    if (/[0-7]/.test(character)) {
      let digits = character;
      while (digits.length < 3 && /[0-7]/.test(source[index + 1] ?? '')) {
        digits += source[++index];
      }
      bytes.push(Number.parseInt(digits, 8) & 0xff);
      continue;
    }
    bytes.push(escapes[character] ?? character.charCodeAt(0));
  }
  return bytesHex(bytes);
}

function canonicalHexString(source, budget) {
  let digits = '';
  for (const character of source) {
    spendDuplicateWork(budget);
    if (!WHITESPACE.has(character.charCodeAt(0))) digits += character;
  }
  if (digits.length % 2 !== 0) digits += '0';
  const bytes = [];
  for (let index = 0; index < digits.length; index += 2) {
    bytes.push(Number.parseInt(digits.slice(index, index + 2), 16));
  }
  return bytesHex(bytes);
}

function canonicalValue(value, source, budget) {
  spendDuplicateWork(budget);
  switch (value.type) {
    case 'array':
      return JSON.stringify(['array', value.values.map((entry) => canonicalValue(entry, source, budget))]);
    case 'dict':
      return JSON.stringify([
        'dict',
        [...value.entries.keys()].sort().map((key) => [
          key,
          canonicalValue(value.entries.get(key), source, budget),
        ]),
      ]);
    case 'reference':
      return JSON.stringify(['reference', value.number, value.generation]);
    case 'number':
      return JSON.stringify(['number', String(value.value)]);
    case 'name':
      return JSON.stringify(['name', value.value]);
    case 'keyword':
      return JSON.stringify(['keyword', value.value]);
    case 'string':
      return JSON.stringify([
        'string',
        canonicalLiteralString(source.slice(value.start + 1, value.end - 1), budget),
      ]);
    case 'hexString':
      return JSON.stringify([
        'string',
        canonicalHexString(source.slice(value.start + 1, value.end - 1), budget),
      ]);
    default:
      return fail(`unsupported duplicate object token ${value.type}`);
  }
}

function canonicalDefinitionValue(definition, objects, source, budget) {
  if (definition.canonical === undefined) {
    const definitionSource = definition.lazy === undefined
      ? source
      : latin1.decode(definition.lazy.bytes);
    definition.canonical = canonicalValue(
      definitionValue(definition, objects),
      definitionSource,
      budget,
    );
  }
  return definition.canonical;
}

function definitionsEquivalent(left, right, objects, source, budget) {
  if (canonicalDefinitionValue(left, objects, source, budget) !==
      canonicalDefinitionValue(right, objects, source, budget)) {
    return false;
  }
  if (left.stream === null || right.stream === null) {
    return left.stream === right.stream;
  }
  const leftLength = left.stream.dataEnd - left.stream.dataStart;
  const rightLength = right.stream.dataEnd - right.stream.dataStart;
  if (leftLength !== rightLength) return false;
  spendDuplicateWork(budget, leftLength);
  for (let offset = 0; offset < leftLength; offset++) {
    if (source[left.stream.dataStart + offset] !== source[right.stream.dataStart + offset]) {
      return false;
    }
  }
  return true;
}

function directInteger(value) {
  return value?.type === 'number' && Number.isSafeInteger(value.value) && value.value >= 0
    ? value.value
    : null;
}

function addCoverage(coverage, key, value) {
  const values = coverage.get(key) ?? new Set();
  values.add(value);
  coverage.set(key, values);
}

function addXrefEntry(entries, key, entry, coverage) {
  if (entry.kind === 'raw') addCoverage(coverage.raw, key, entry.offset);
  if (entry.kind === 'packed') {
    addCoverage(coverage.packed, key, `${entry.objectStream}:${entry.index}`);
  }
  if (!entries.has(key)) entries.set(key, entry);
}

function parseClassicXref(source, offset, entries, coverage) {
  const parser = new Parser(source, new Map());
  parser.position = offset;
  if (parser.nextToken()?.value !== 'xref') return null;
  const added = [];
  for (;;) {
    const token = parser.nextToken();
    if (token?.type === 'keyword' && token.value === 'trailer') {
      const trailer = parser.parseValue();
      if (trailer.type !== 'dict') fail('classic xref trailer is not a dictionary');
      return {
        previous: directInteger(trailer.entries.get('Prev')),
        supplemental: directInteger(trailer.entries.get('XRefStm')),
        added,
      };
    }
    const first = directInteger(token);
    const count = directInteger(parser.nextToken());
    if (first === null || count === null) fail('classic xref subsection header is invalid');
    if (count > MAX_OBJECTS || first + count > Number.MAX_SAFE_INTEGER) {
      throw new ResourceLimitError(`PDF xref row count exceeds ${MAX_OBJECTS}`);
    }
    for (let index = 0; index < count; index++) {
      const rawOffset = directInteger(parser.nextToken());
      const generation = directInteger(parser.nextToken());
      const status = parser.nextToken();
      if (rawOffset === null || generation === null ||
          status?.type !== 'keyword' || (status.value !== 'n' && status.value !== 'f')) {
        fail('classic xref row is invalid');
      }
      const key = referenceKey(first + index, generation);
      const entry = status.value === 'n' ? {kind: 'raw', offset: rawOffset} : {kind: 'free'};
      addXrefEntry(entries, key, entry, coverage);
      added.push(key);
    }
  }
}

function xrefField(data, offset, width, defaultValue) {
  if (width === 0) return defaultValue;
  let value = 0;
  for (let index = 0; index < width; index++) {
    value = value * 256 + data[offset + index];
    if (!Number.isSafeInteger(value)) fail('xref stream field exceeds the safe integer range');
  }
  return value;
}

function xrefIndexes(dictionary) {
  const w = dictionary.entries.get('W');
  if (w?.type !== 'array' || w.values.length !== 3) fail('xref stream /W is invalid');
  const widths = w.values.map(directInteger);
  if (
    widths.some(
      (value) =>
        value === null || value < 0 || value > MAX_XREF_FIELD_BYTES,
    ) ||
    widths.reduce((sum, value) => sum + value, 0) === 0 ||
    widths.reduce((sum, value) => sum + value, 0) > MAX_XREF_ROW_BYTES
  ) {
    // This is a budget rejection, not a recoverable xref syntax variant:
    // xrefPrecedence intentionally falls back on syntax errors, so it must not
    // swallow an attempt to make the row width itself the expansion.
    throw new ResourceLimitError(
      'xref stream field widths exceed the preflight budget',
    );
  }
  const size = directInteger(dictionary.entries.get('Size'));
  if (size === null) fail('xref stream /Size is invalid');
  const index = dictionary.entries.get('Index');
  let indexes = [0, size];
  if (index !== undefined) {
    if (index.type !== 'array' || index.values.length % 2 !== 0 || index.values.length === 0) {
      fail('xref stream /Index is invalid');
    }
    indexes = index.values.map(directInteger);
    if (indexes.some((value) => value === null)) fail('xref stream /Index is invalid');
  }
  return {widths, indexes};
}

function parseXrefStream(stream, bytes, objects, entries, coverage, xrefBudget) {
  const indexes = xrefIndexes(stream.dictionary);
  const filterState = filtersIn(stream.dictionary, objects);
  const result = decodeStream(
    bytes.subarray(stream.dataStart, stream.dataEnd),
    stream,
    filterState,
    objects,
    (amount) => {
      xrefBudget.bytes += amount;
      if (
        !Number.isSafeInteger(xrefBudget.bytes) ||
        xrefBudget.bytes > MAX_XREF_DECODED_BYTES
      ) {
        throw new ResourceLimitError(
          `decoded xref streams exceed ${MAX_XREF_DECODED_BYTES} bytes`,
        );
      }
    },
  );
  if (result.data === null) fail('xref stream has no decoded entries');
  stream.xrefChecked = true;
  const data = result.data;
  const rowBytes = indexes.widths.reduce((sum, value) => sum + value, 0);
  if (data.byteLength % rowBytes !== 0) fail('xref stream rows are truncated');
  let declaredRows = 0;
  for (let index = 1; index < indexes.indexes.length; index += 2) {
    declaredRows += indexes.indexes[index];
  }
  if (!Number.isSafeInteger(declaredRows) || declaredRows > MAX_OBJECTS) {
    throw new ResourceLimitError(`PDF xref row count exceeds ${MAX_OBJECTS}`);
  }
  let row = 0;
  const added = [];
  for (let index = 0; index < indexes.indexes.length; index += 2) {
    const first = indexes.indexes[index];
    const count = indexes.indexes[index + 1];
    for (let item = 0; item < count; item++, row++) {
      const at = row * rowBytes;
      if (at + rowBytes > data.byteLength) fail('xref stream /Index exceeds decoded rows');
      const type = xrefField(data, at, indexes.widths[0], 1);
      const second = xrefField(data, at + indexes.widths[0], indexes.widths[1], 0);
      const third = xrefField(
        data,
        at + indexes.widths[0] + indexes.widths[1],
        indexes.widths[2],
        0,
      );
      const key = referenceKey(first + item, type === 2 ? 0 : third);
      if (type === 0) addXrefEntry(entries, key, {kind: 'free'}, coverage);
      else if (type === 1) addXrefEntry(entries, key, {kind: 'raw', offset: second}, coverage);
      else if (type === 2) addXrefEntry(entries, key, {kind: 'packed', objectStream: second, index: third}, coverage);
      else fail('xref stream entry type is invalid');
      added.push(key);
    }
  }
  if (row * rowBytes !== data.byteLength) fail('xref stream has rows outside /Index');
  return {
    previous: directInteger(stream.dictionary.entries.get('Prev')),
    supplemental: null,
    added,
  };
}

function xrefPrecedence(source, bytes, objects, streams, duplicateBudget, xrefBudget) {
  const start = source.lastIndexOf('startxref');
  if (start < 0) return null;
  const match = /^startxref\s+(\d+)/.exec(source.slice(start, start + 64));
  if (match === null) return null;
  try {
    const entries = new Map();
    entries.rawCoverage = new Map();
    entries.packedCoverage = new Map();
    const coverage = {raw: entries.rawCoverage, packed: entries.packedCoverage};
    const queue = [Number(match[1])];
    const visited = new Set();
    let rowCount = 0;
    while (queue.length > 0) {
      const offset = queue.shift();
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= source.length || visited.has(offset)) {
        return null;
      }
      if (visited.size >= MAX_XREF_SECTIONS) {
        throw new ResourceLimitError(`PDF xref section count exceeds ${MAX_XREF_SECTIONS}`);
      }
      visited.add(offset);
      const parser = new Parser(source, new Map());
      parser.position = offset;
      const first = parser.nextToken();
      let section;
      if (first?.type === 'keyword' && first.value === 'xref') {
        section = parseClassicXref(source, offset, entries, coverage);
      } else {
        const stream = streams.find((candidate) => candidate.rawOffset === offset);
        if (stream === undefined) return null;
        section = parseXrefStream(
          stream,
          bytes,
          objects,
          entries,
          coverage,
          xrefBudget,
        );
      }
      if (section === null) return null;
      rowCount += section.added.length;
      spendDuplicateWork(duplicateBudget, section.added.length);
      if (rowCount > MAX_OBJECTS) {
        throw new ResourceLimitError(`PDF xref row count exceeds ${MAX_OBJECTS}`);
      }
      if (section.supplemental !== null) queue.push(section.supplemental);
      if (section.previous !== null) queue.push(section.previous);
    }

    for (const [key, definitions] of objects) {
      if (definitions.length < 2) continue;
      const covered = entries.rawCoverage.get(key);
      const uncovered = definitions.some((definition) => !covered?.has(definition.rawOffset));
      if (!uncovered) continue;
      for (let index = 1; index < definitions.length; index++) {
        if (!definitionsEquivalent(
          definitions[0],
          definitions[index],
          objects,
          source,
          duplicateBudget,
        )) {
          return null;
        }
      }
    }

    const selected = new Map();
    for (const [key, definitions] of objects) {
      const entry = entries.get(key);
      if (entry?.kind !== 'raw') continue;
      const definition = definitions.find((candidate) => candidate.rawOffset === entry.offset);
      if (definition === undefined) return null;
      selected.set(key, [definition]);
    }
    objects.clear();
    for (const [key, definitions] of selected) objects.set(key, definitions);
    return entries;
  } catch (error) {
    if (error instanceof ResourceLimitError) throw error;
    return null;
  }
}

function dedupeRawDefinitions(objects, source, duplicateBudget) {
  for (const [key, definitions] of objects) {
    for (let index = 1; index < definitions.length; index++) {
      if (!definitionsEquivalent(definitions[0], definitions[index], objects, source, duplicateBudget)) {
        fail(`indirect object ${key} is ambiguous`);
      }
    }
  }
}

function validateStreamLengths(source, objects, streams) {
  const parser = new Parser(source, objects);
  // Length revalidation happens only after ObjStm members are registered, so
  // forward and packed scalar references share the same exact-boundary checks.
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
}

function resolutionContext() {
  return {visited: new Set(), depth: 0};
}

function resolveObject(value, objects, context = resolutionContext()) {
  let resolved = value;
  const entered = [];
  try {
    while (resolved?.type === 'reference') {
      const key = referenceKey(resolved.number, resolved.generation);
      if (context.visited.has(key)) fail(`cyclic indirect object reference ${key}`);
      if (context.depth >= MAX_REFERENCE_DEPTH) {
        throw new ResourceLimitError(
          `indirect object reference depth exceeds ${MAX_REFERENCE_DEPTH}`,
        );
      }
      context.visited.add(key);
      entered.push(key);
      context.depth++;
      const definitions = objects.get(key);
      if (definitions === undefined) fail(`referenced indirect object ${key} is missing`);
      resolved = definitionValue(definitions[0], objects);
    }
    return resolved;
  } finally {
    // Reuse along a different path (siblings or a diamond) is not a cycle.
    // Only ids below the currently active resolution stack remain visited.
    for (const key of entered) {
      context.visited.delete(key);
      context.depth--;
    }
  }
}

function forkResolutionContext(context) {
  return {visited: new Set(context.visited), depth: context.depth};
}

function filtersIn(dictionary, objects, names = {}) {
  const context = resolutionContext();
  const filterKey = names.filter ?? 'Filter';
  const filter = dictionary.entries.get(filterKey);
  if (filter === undefined) return {filters: [], context};
  const resolved = resolveObject(filter, objects, context);
  const values = resolved.type === 'array' ? resolved.values : [resolved];
  const filters = values.map((value) => {
    const name = resolveObject(value, objects, context);
    if (name.type !== 'name') fail('stream /Filter is not a name or an array of names');
    return {name: name.value, parms: null};
  });

  const parmsKey = names.parms ?? 'DecodeParms';
  const parmsValue = dictionary.entries.get(parmsKey);
  if (parmsValue === undefined) return {filters, context};
  const resolvedParmsValue = resolveObject(parmsValue, objects, context);
  const isArray = resolvedParmsValue.type === 'array';
  if (!isArray && filters.length !== 1) fail('scalar /DecodeParms requires exactly one filter');
  const parms = isArray ? resolvedParmsValue.values : [resolvedParmsValue];
  if (parms.length !== filters.length) fail('/DecodeParms count disagrees with /Filter count');
  for (let index = 0; index < filters.length; index++) {
    const value = parms[index];
    if (value?.type === 'keyword' && value.value === 'null') continue;
    const dictionary = resolveObject(value, objects, context);
    if (dictionary.type !== 'dict') fail('stream /DecodeParms is not a dictionary or null');
    filters[index].parms = dictionary;
  }
  return {filters, context};
}

function lzwEarlyChange(parms, objects, context) {
  if (parms === null) return 1;
  const value = parms.entries.get('EarlyChange');
  if (value === undefined) return 1;
  const resolved = resolveObject(value, objects, context);
  if (resolved.type !== 'number' || (resolved.value !== 0 && resolved.value !== 1)) {
    fail('LZW /EarlyChange must resolve to 0 or 1');
  }
  return resolved.value;
}

function predictorParameters(parms, objects, context) {
  const defaults = {predictor: 1, colors: 1, bitsPerComponent: 8, columns: 1};
  if (parms === null) return defaults;
  for (const key of ['Predictor', 'Colors', 'BitsPerComponent', 'Columns']) {
    const value = parms.entries.get(key);
    if (value === undefined) continue;
    const resolved = resolveObject(value, objects, context);
    if (resolved.type !== 'number') fail(`predictor /${key} does not resolve to a number`);
    defaults[key[0].toLowerCase() + key.slice(1)] = resolved.value;
  }
  return defaults;
}

function decodeStream(
  compressed,
  stream,
  filterState,
  objects,
  charge,
  inline = false,
  expectedImageBytes = undefined,
) {
  const {filters, context} = filterState;
  const resolve = (value) => resolveObject(value, objects, context);
  if (filters.some(({name}) => UNSUPPORTED_IMAGE_CODECS.has(name))) {
    failFilter('JPX, JBIG2, and CCITT stream filters are unsupported in v1');
  }
  if (inline && filters.some(({name}) => IMAGE_CODECS.has(name))) {
    failFilter('inline image codecs are unsupported in v1');
  }
  const subtype = stream.dictionary.entries.get('Subtype');
  const isImage = inline || (subtype !== undefined && resolve(subtype)?.value === 'Image');
  const imageAccounting = isImage
    ? accountImageXObject(stream.dictionary, {resolve})
    : null;
  const imageBytes = imageAccounting === null
    ? 0
    : expectedImageBytes ?? imageAccounting.sourceBytes;
  const imageCharge = imageAccounting?.decodedBytes ?? 0;
  let decoded = compressed;
  if (filters.length === 0) {
    if (inline && decoded.byteLength !== imageBytes) {
      fail(`inline image has ${decoded.byteLength} data bytes; expected ${imageBytes}`);
    }
    charge(Math.max(decoded.byteLength, imageCharge));
    return {data: decoded, isImage};
  }
  for (let index = 0; index < filters.length; index++) {
    const {name: filter, parms} = filters[index];
    if (filter === 'Crypt') fail('/Crypt streams are unsupported');
    if (IMAGE_CODECS.has(filter)) {
      if (index !== filters.length - 1) fail('an image codec must end the filter pipeline');
      charge(accountDctImage(stream.dictionary, {resolve}, decoded).decodedBytes);
      return {data: null, isImage: true};
    }
    if (FLATE.has(filter)) decoded = decodeFlateBounded(decoded, MAX_DECODED_STREAM_BYTES, pako, charge);
    else if (LZW.has(filter)) {
      decoded = decodeLzwBounded(
        decoded,
        MAX_DECODED_STREAM_BYTES,
        lzwEarlyChange(parms, objects, context),
        charge,
      );
    } else if (RUN_LENGTH.has(filter)) decoded = decodeRunLengthBounded(decoded, MAX_DECODED_STREAM_BYTES, charge);
    else if (ASCII_HEX.has(filter)) decoded = decodeAsciiHexBounded(decoded, MAX_DECODED_STREAM_BYTES, charge);
    else if (ASCII_85.has(filter)) decoded = decodeAscii85Bounded(decoded, MAX_DECODED_STREAM_BYTES, charge);
    else fail(`unsupported stream filter /${filter}`);
    if (FLATE.has(filter) || LZW.has(filter)) {
      const parameters = predictorParameters(parms, objects, context);
      if (parameters.predictor !== 1) {
        decoded = applyPredictorBounded(decoded, parameters, MAX_DECODED_STREAM_BYTES, charge);
      }
    }
  }
  if (inline && decoded.byteLength !== imageBytes) {
    fail(`inline image decodes to ${decoded.byteLength} bytes; expected ${imageBytes}`);
  }
  if (isImage && imageCharge > decoded.byteLength) {
    charge(imageCharge - decoded.byteLength);
  }
  return {data: decoded, isImage};
}

const INLINE_IMAGE_KEYS = new Map([
  ['BPC', 'BitsPerComponent'], ['CS', 'ColorSpace'], ['D', 'Decode'],
  ['DP', 'DecodeParms'], ['F', 'Filter'], ['H', 'Height'], ['IM', 'ImageMask'],
  ['I', 'Interpolate'], ['W', 'Width'],
]);

function inlineDictionary(parser, start) {
  const entries = new Map();
  for (;;) {
    const key = parser.nextToken();
    if (key === null) {
      parser.position = start;
      return null;
    }
    if (key.type === 'keyword' && key.value === 'ID') {
      return {type: 'dict', entries, dataStart: key.end};
    }
    if (key.type !== 'name') {
      // A bare BI operator without a name/ID attribute list is not an inline
      // image. Resume ordinary content tokenization immediately after BI.
      parser.position = start;
      return null;
    }
    const canonical = INLINE_IMAGE_KEYS.get(key.value) ?? key.value;
    if (entries.has(canonical)) fail(`duplicate inline image key /${canonical}`);
    entries.set(canonical, parser.parseValue());
  }
}

function pdfWhitespace(character) {
  return character !== undefined && WHITESPACE.has(character.charCodeAt(0));
}

function rawInlineEnd(source, dataStart, expectedBytes) {
  const dataEnd = dataStart + expectedBytes;
  let marker = dataEnd;
  while (pdfWhitespace(source[marker])) marker++;
  if (
    !pdfWhitespace(source[dataEnd]) ||
    !source.startsWith('EI', marker) || !pdfWhitespace(source[marker + 2])
  ) {
    return null;
  }
  return {dataEnd, next: marker + 2};
}

function filteredInlineEnd(source, from, dataStart) {
  let marker = source.indexOf('EI', from);
  while (marker !== -1) {
    const previous = source[marker - 1];
    if (pdfWhitespace(previous) && pdfWhitespace(source[marker + 2])) {
      let dataEnd = marker - 1;
      if (previous === '\n' && source[dataEnd - 1] === '\r') dataEnd--;
      if (dataEnd >= dataStart) return {dataEnd, next: marker + 2, marker};
    }
    marker = source.indexOf('EI', marker + 2);
  }
  return null;
}

function rejectInlineImageCodecs(filters) {
  if (filters.some(({name}) => UNSUPPORTED_IMAGE_CODECS.has(name))) {
    failFilter('inline image codecs are unsupported in v1');
  }
  if (filters.some(({name}) => IMAGE_CODECS.has(name))) {
    failFilter('inline image codecs are unsupported in v1');
  }
}

function scanInlineImages(decoded, objects, charge, currentCharge, candidateBudget) {
  const source = latin1.decode(decoded);
  const parser = new Parser(source, objects);
  while (parser.position < source.length) {
    let token;
    try {
      token = parser.nextToken();
    } catch (error) {
      // Non-text streams can contain lexer delimiters. Never rewind and rescan
      // the offending token; only a recognized inline image is grammar-strict.
      if (error instanceof UnsupportedStreamSyntaxError) continue;
      throw error;
    }
    if (token === null) break;
    if (token.type !== 'keyword' || token.value !== 'BI') continue;
    const dictionary = inlineDictionary(parser, token.end);
    if (dictionary === null) continue;
    let dataStart = dictionary.dataStart;
    if (source.startsWith('\r\n', dataStart)) dataStart += 2;
    else if (pdfWhitespace(source[dataStart])) dataStart++;
    else fail('inline image ID is not followed by whitespace');
    const stream = {dictionary};
    const filterState = filtersIn(dictionary, objects);
    rejectInlineImageCodecs(filterState.filters);
    const resolve = (value) => resolveObject(value, objects, filterState.context);
    const expectedBytes = accountImageXObject(dictionary, {resolve}).sourceBytes;
    if (filterState.filters.length === 0) {
      const end = rawInlineEnd(source, dataStart, expectedBytes);
      if (end === null) fail('unfiltered inline image data length does not reach whitespace EI');
      decodeStream(
        decoded.subarray(dataStart, end.dataEnd),
        stream,
        filterState,
        objects,
        charge,
        true,
        expectedBytes,
      );
      parser.position = end.next;
      continue;
    }

    let accepted = null;
    let searchAt = dataStart;
    let lastError = null;
    while (accepted === null) {
      const end = filteredInlineEnd(source, searchAt, dataStart);
      if (end === null) break;
      candidateBudget.count++;
      if (candidateBudget.count > 64) {
        throw new ResourceLimitError(
          `inline EI document candidate count exceeds 64 (candidateBytes=${candidateBudget.bytes})`,
        );
      }
      const candidateContext = forkResolutionContext(filterState.context);
      const candidateState = {filters: filterState.filters, context: candidateContext};
      const startingTotal = currentCharge();
      let tentativeBytes = 0;
      const tentativeCharge = (amount) => {
        tentativeBytes += amount;
        candidateBudget.bytes += amount;
        const projectedTotal = startingTotal + tentativeBytes;
        if (
          !Number.isSafeInteger(candidateBudget.bytes) ||
          !Number.isSafeInteger(projectedTotal) ||
          candidateBudget.bytes > MAX_DECODED_DOCUMENT_BYTES ||
          projectedTotal > MAX_DECODED_DOCUMENT_BYTES
        ) {
          throw new ResourceLimitError(
            `inline EI candidate work or decoded document exceeds ${MAX_DECODED_DOCUMENT_BYTES} bytes (candidateBytes=${candidateBudget.bytes})`,
          );
        }
      };
      try {
        decodeStream(
          decoded.subarray(dataStart, end.dataEnd),
          stream,
          candidateState,
          objects,
          tentativeCharge,
          true,
          expectedBytes,
        );
        accepted = {end, context: candidateContext, charged: tentativeBytes};
      } catch (error) {
        if (
          error instanceof ResourceLimitError ||
          error instanceof UnsupportedStreamFilterError ||
          (!(error instanceof UnsupportedStreamSyntaxError) && !(error instanceof DecodeError))
        ) {
          throw error;
        }
        lastError = error;
        searchAt = end.next;
      }
    }
    if (accepted === null) {
      fail(`filtered inline image has no exact-size EI candidate within 64 tries${lastError ? `: ${lastError.message}` : ''}`);
    }
    // Failed attempts roll back both resolution state and aggregate charges.
    // Successful work commits exactly once to the surrounding stream context.
    filterState.context = accepted.context;
    charge(accepted.charged);
    parser.position = accepted.end.next;
  }
}

function validateObjectStream(
  stream,
  decoded,
  source,
  objects,
  context,
  addObjects,
  duplicateBudget,
  xrefEntries,
) {
  const resolve = (value) => resolveObject(value, objects, context);
  const nValue = stream.dictionary.entries.get('N');
  const firstValue = stream.dictionary.entries.get('First');
  const n = nValue === undefined ? undefined : resolve(nValue);
  const first = firstValue === undefined ? undefined : resolve(firstValue);
  if (n?.type !== 'number' || !Number.isSafeInteger(n.value) || n.value < 0) {
    fail('object stream /N is not a non-negative safe integer');
  }
  addObjects(n.value);
  if (first?.type !== 'number' || !Number.isSafeInteger(first.value) || first.value < 0) {
    fail('object stream /First is not a non-negative safe integer');
  }
  if (first.value > decoded.byteLength) fail('object stream /First exceeds its decoded bytes');
  const headerSource = latin1.decode(decoded.subarray(0, first.value));
  const parser = new Parser(headerSource, new Map());
  const pairs = [];
  const integer = () => {
    const token = parser.nextToken();
    if (token?.type !== 'number' || !Number.isSafeInteger(token.value) || token.value < 0) {
      fail('object stream header does not contain exactly 2N non-negative integers');
    }
    return token.value;
  };
  for (let index = 0; index < n.value; index++) {
    pairs.push({number: integer(), offset: integer()});
  }
  parser.skipIgnored();
  if (parser.position !== headerSource.length) {
    fail('object stream header pair count does not match /N');
  }
  const body = decoded.subarray(first.value);
  const members = [];
  const pendingIds = new Map();
  let previousOffset = -1;
  for (let index = 0; index < pairs.length; index++) {
    const pair = pairs[index];
    const end = index + 1 < pairs.length ? pairs[index + 1].offset : body.byteLength;
    if (
      pair.offset <= previousOffset || pair.offset < 0 ||
      pair.offset >= body.byteLength || end > body.byteLength
    ) {
      fail('object stream member offsets are not increasing and inside decoded bytes');
    }
    previousOffset = pair.offset;
    const key = referenceKey(pair.number, 0);
    const candidate = {stream: null, lazy: {bytes: body.subarray(pair.offset, end)}};
    const active = xrefEntries?.get(key);
    const activeMatch = xrefEntries === null || (
      active?.kind === 'packed' && active.objectStream === stream.number && active.index === index
    );
    if (xrefEntries !== null && !activeMatch) {
      const covered = xrefEntries.packedCoverage.get(key)?.has(`${stream.number}:${index}`);
      if (covered) continue;
    }
    const pending = pendingIds.get(key);
    const existing = pending === undefined ? objects.get(key) ?? [] : [pending];
    if (xrefEntries !== null && activeMatch) {
      if (existing.length > 0) fail(`object stream member ${key} is ambiguous`);
    } else if (!existing.every((definition) => definitionsEquivalent(
      definition,
      candidate,
      objects,
      source,
      duplicateBudget,
    ))) {
      fail(`object stream member ${key} is ambiguous`);
    }
    // Keep the first equivalent definition for resolution. Validate every pair
    // before making any newly-seen member visible to the shared object map.
    if (existing.length === 0) {
      pendingIds.set(key, candidate);
      if (activeMatch) members.push({key, definition: candidate});
    }
  }
  for (const member of members) {
    objects.set(member.key, [member.definition]);
  }
  return n.value;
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
    const inventoryResult = inventory(source, bytes);
    const {objects, streams} = inventoryResult;
    let documentDecodedBytes = inventoryResult.xrefDecodedBytes ?? 0;
    if (documentDecodedBytes > MAX_DECODED_DOCUMENT_BYTES) {
      throw new ResourceLimitError(
        `decoded document streams exceed ${MAX_DECODED_DOCUMENT_BYTES} bytes`,
      );
    }
    const candidateBudget = {count: 0, bytes: 0};
    let objectCount = inventoryResult.objectCount;
    const charge = (amount) => {
      documentDecodedBytes += amount;
      if (!Number.isSafeInteger(documentDecodedBytes) || documentDecodedBytes > MAX_DECODED_DOCUMENT_BYTES) {
        throw new ResourceLimitError(
          `decoded document streams exceed ${MAX_DECODED_DOCUMENT_BYTES} bytes`,
        );
      }
    };

    const processedObjectStreams = new Set();
    for (let discovered = true; discovered;) {
      discovered = false;
      for (const stream of streams) {
        if (processedObjectStreams.has(stream)) continue;
        const typeValue = stream.dictionary.entries.get('Type');
        const type = typeValue === undefined ? undefined : resolveObject(typeValue, objects);
        if (type?.type !== 'name' || type.value !== 'ObjStm') continue;
        const active = inventoryResult.xrefEntries?.get(referenceKey(stream.number, stream.generation));
        if (inventoryResult.xrefEntries !== null && (
          active?.kind !== 'raw' || active.offset !== stream.rawOffset
        )) {
          continue;
        }
        const filterState = filtersIn(stream.dictionary, objects);
        const {data, isImage} = decodeStream(
          bytes.subarray(stream.dataStart, stream.dataEnd),
          stream,
          filterState,
          objects,
          charge,
        );
        if (data === null) fail('object stream has no decoded member bytes');
        validateObjectStream(stream, data, source, objects, filterState.context, (count) => {
          objectCount += count;
          if (objectCount > MAX_OBJECTS) {
            throw new ResourceLimitError(`PDF object count exceeds ${MAX_OBJECTS}`);
          }
        }, inventoryResult.duplicateBudget, inventoryResult.xrefEntries);
        if (!isImage) {
          scanInlineImages(data, objects, charge, () => documentDecodedBytes, candidateBudget);
        }
        processedObjectStreams.add(stream);
        discovered = true;
      }
    }
    validateStreamLengths(source, objects, streams);

    for (const stream of streams) {
      if (processedObjectStreams.has(stream)) continue;
      const filterState = filtersIn(stream.dictionary, objects);
      // Xref streams already decoded by xrefPrecedence were charged there.
      // Unreferenced /Type /XRef streams still go through the normal decode
      // path below, so an attacker cannot hide an unaccounted stream there.
      if (stream.xrefChecked === true) continue;
      const {data, isImage} = decodeStream(
        bytes.subarray(stream.dataStart, stream.dataEnd),
        stream,
        filterState,
        objects,
        charge,
      );
      const typeValue = stream.dictionary.entries.get('Type');
      const type = typeValue === undefined ? undefined : resolveObject(typeValue, objects, filterState.context);
      if (type?.type === 'name' && type.value === 'ObjStm') {
        if (data === null) fail('object stream has no decoded member bytes');
        validateObjectStream(stream, data, source, objects, filterState.context, (count) => {
          objectCount += count;
          if (objectCount > MAX_OBJECTS) {
            throw new ResourceLimitError(`PDF object count exceeds ${MAX_OBJECTS}`);
          }
        }, inventoryResult.duplicateBudget, inventoryResult.xrefEntries);
      }
      if (isImage) continue;
      scanInlineImages(data, objects, charge, () => documentDecodedBytes, candidateBudget);
    }
  } catch (error) {
    if (
      error instanceof ResourceLimitError ||
      error instanceof UnsupportedStreamSyntaxError ||
      error instanceof UnsupportedStreamFilterError
    ) {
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
