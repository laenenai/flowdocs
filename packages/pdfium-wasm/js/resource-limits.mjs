// Browser-safe resource checks performed before PDFium sees untrusted bytes.
// A conservative object-aware tokenizer inventories stream dictionaries and
// resolves references; no regular expression decides whether bytes are taxed.
// Pako emits 64 KiB chunks through onData, so over-budget Flate output is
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

export class UnsupportedStreamSyntaxError extends Error {
  constructor(detail) {
    super(detail);
    this.name = 'UnsupportedStreamSyntaxError';
    this.code = 'UnsupportedStreamSyntax';
  }
}

const latin1 = new TextDecoder('latin1');
const FLATE = new Set(['FlateDecode', 'Fl']);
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
  constructor(source, objects, candidates, dependencies) {
    this.source = source;
    this.position = 0;
    this.objects = objects;
    this.candidates = candidates;
    this.dependencies = dependencies;
  }

  skipIgnored() {
    for (;;) {
      while (this.position < this.source.length) {
        const byte = this.source.charCodeAt(this.position);
        if (!WHITESPACE.has(byte)) break;
        this.position++;
      }
      if (this.source[this.position] !== '%') return;
      while (this.position < this.source.length) {
        const character = this.source[this.position++];
        if (character === '\r' || character === '\n') break;
      }
    }
  }

  nextToken() {
    this.skipIgnored();
    if (this.position >= this.source.length) return null;
    const start = this.position;
    const character = this.source[this.position++];
    if (character === '/' ) return this.name(start);
    if (character === '(') return this.literalString(start);
    if (character === '<') {
      if (this.source[this.position] === '<') {
        this.position++;
        return {type: 'dictStart', start, end: this.position};
      }
      return this.hexString(start);
    }
    if (character === '>' && this.source[this.position] === '>') {
      this.position++;
      return {type: 'dictEnd', start, end: this.position};
    }
    if (character === '[') return {type: 'arrayStart', start, end: this.position};
    if (character === ']') return {type: 'arrayEnd', start, end: this.position};
    if (DELIMITERS.has(character)) return {type: 'delimiter', value: character, start, end: this.position};

    while (this.position < this.source.length) {
      const byte = this.source.charCodeAt(this.position);
      if (WHITESPACE.has(byte) || DELIMITERS.has(this.source[this.position])) break;
      this.position++;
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
        this.position += 3;
      } else {
        value += character;
        this.position++;
      }
    }
    if (this.position === start + 1) fail(`empty PDF name at byte ${start}`);
    return {type: 'name', value, start, end: this.position};
  }

  literalString(start) {
    let depth = 1;
    while (this.position < this.source.length) {
      const character = this.source[this.position++];
      if (character === '\\') {
        if (this.position >= this.source.length) break;
        const escaped = this.source[this.position++];
        if (escaped === '\r' && this.source[this.position] === '\n') this.position++;
        else if (/[0-7]/.test(escaped)) {
          let digits = 1;
          while (digits < 3 && /[0-7]/.test(this.source[this.position] ?? '')) {
            this.position++;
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
    let digits = 0;
    while (this.position < this.source.length) {
      const character = this.source[this.position++];
      const byte = character.charCodeAt(0);
      if (character === '>') return {type: 'hexString', start, end: this.position};
      if (WHITESPACE.has(byte)) continue;
      if (!HEX.test(character)) fail(`invalid hexadecimal string at byte ${start}`);
      digits++;
    }
    return fail(`unterminated hexadecimal string at byte ${start}`);
  }

  parseValue() {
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
          values.push(this.parseValue());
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
          entries.set(key.value, this.parseValue());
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

  objectHeader() {
    const start = this.position;
    const number = this.nextToken();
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

  resolveReference(reference) {
    const key = referenceKey(reference.number, reference.generation);
    const known = this.objects.get(key);
    if (known !== undefined) return known.value;
    const candidates = this.candidates.get(key) ?? [];
    if (candidates.length !== 1) {
      fail(`indirect object ${key} is missing or ambiguous`);
    }
    this.dependencies.add(key);
    return candidates[0].value;
  }

  resolveLength(value) {
    let resolved = value;
    const visited = new Set();
    while (resolved?.type === 'reference') {
      const key = referenceKey(resolved.number, resolved.generation);
      if (visited.has(key)) fail(`cyclic stream length reference ${key}`);
      visited.add(key);
      resolved = resolved.type === 'reference' ? this.resolveReference(resolved) : resolved;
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
    const length = this.resolveLength(lengthValue);
    const dataEnd = dataStart + length;
    if (!Number.isSafeInteger(dataEnd) || dataEnd > this.source.length) {
      fail(`stream object ${header.number} extends beyond the PDF input`);
    }
    let trailer = dataEnd;
    if (this.source.startsWith('\r\n', trailer)) trailer += 2;
    else if (this.source[trailer] === '\n' || this.source[trailer] === '\r') trailer++;
    if (!this.source.startsWith('endstream', trailer)) {
      fail(`stream object ${header.number} length does not reach endstream`);
    }
    this.position = trailer + 'endstream'.length;
    const end = this.nextToken();
    if (end?.type !== 'keyword' || end.value !== 'endobj') {
      fail(`stream object ${header.number} has no endobj after endstream`);
    }
    return {value, stream: {dataStart, dataEnd}};
  }
}

function candidateObjects(source) {
  const candidates = new Map();
  // This pass only locates reference candidates. The strict pass must later
  // visit every candidate used for a forward /Length outside stream bytes.
  const header = /(?<![A-Za-z0-9])(\d+)[\x00\t\n\f\r ]+(\d+)[\x00\t\n\f\r ]+obj(?=[\x00\t\n\f\r \[\]<()/%])/g;
  for (const match of source.matchAll(header)) {
    const number = Number(match[1]);
    const generation = Number(match[2]);
    if (!Number.isSafeInteger(number) || !Number.isSafeInteger(generation)) continue;
    const parser = new Parser(source, new Map(), new Map(), new Set());
    parser.position = match.index;
    try {
      const parsedHeader = parser.objectHeader();
      if (parsedHeader === null) continue;
      const parsed = parser.readObject({number, generation});
      if (parsed.stream !== null) continue;
      const key = referenceKey(number, generation);
      const entries = candidates.get(key) ?? [];
      entries.push({offset: match.index, value: parsed.value});
      candidates.set(key, entries);
    } catch {
      // A byte pattern inside a string or random stream need not be an object.
      // A reference that resolves only to such a pattern is rejected later.
    }
  }
  return candidates;
}

function inventory(source) {
  const candidates = candidateObjects(source);
  const objects = new Map();
  const dependencies = new Set();
  const visited = new Set();
  const streams = [];
  const parser = new Parser(source, objects, candidates, dependencies);
  let encrypted = false;

  while (parser.position < source.length) {
    const tokenPosition = parser.position;
    const token = parser.nextToken();
    if (token === null) break;
    if (token.type === 'keyword' && token.value === 'trailer') {
      const trailer = parser.parseValue();
      if (trailer.type !== 'dict') fail('trailer is not a dictionary');
      if (trailer.entries.has('Encrypt')) encrypted = true;
      continue;
    }

    parser.position = tokenPosition;
    const header = parser.objectHeader();
    if (header === null) {
      parser.nextToken();
      continue;
    }
    const parsed = parser.readObject(header);
    const key = referenceKey(header.number, header.generation);
    visited.add(key);
    objects.set(key, parsed);
    if (parsed.value.type === 'dict' && parsed.value.entries.has('Encrypt')) encrypted = true;
    if (parsed.stream !== null) streams.push({number: header.number, ...parsed.stream, dictionary: parsed.value});
  }

  // Raw candidate lookup is permitted only to bridge a forward /Length. A
  // definition found solely inside skipped stream bytes is never authoritative.
  for (const key of dependencies) {
    if (!visited.has(key)) fail(`indirect stream /Length object ${key} is missing`);
  }
  if (encrypted) fail('encrypted streams are unsupported');
  return {objects, streams};
}

function resolveObject(value, objects, visited = new Set()) {
  let resolved = value;
  while (resolved?.type === 'reference') {
    const key = referenceKey(resolved.number, resolved.generation);
    if (visited.has(key)) fail(`cyclic indirect object reference ${key}`);
    visited.add(key);
    resolved = objects.get(key)?.value;
    if (resolved === undefined) fail(`referenced indirect object ${key} is missing`);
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
    throw new UnsupportedStreamSyntaxError(inflater.msg || 'invalid or incomplete Flate stream');
  }
  return decoded;
}

/**
 * Bounds raw streams and direct/indirect single-Flate streams in original PDF
 * byte syntax. Other filter chains are charged their compressed byte length;
 * their expansion remains PDFium's responsibility and a separately named risk.
 * Accepted single-Flate streams are deliberately inflated again by PDFium.
 */
export function checkDecodedStreamLimits(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new ResourceLimitError(`PDF input exceeds ${MAX_DOCUMENT_BYTES} bytes`);
  }

  // windows-1252 has exactly one JavaScript code unit per input byte, so every
  // token/data offset in this string is also an offset into the Uint8Array.
  const source = latin1.decode(bytes);
  const {objects, streams} = inventory(source);
  let documentDecodedBytes = 0;
  for (const stream of streams) {
    const filters = filtersIn(stream.dictionary, objects);
    let accounted = stream.dataEnd - stream.dataStart;
    if (filters.length === 1 && FLATE.has(filters[0])) {
      accounted = decodedFlateSize(bytes.subarray(stream.dataStart, stream.dataEnd));
    }
    documentDecodedBytes += accounted;
    if (documentDecodedBytes > MAX_DECODED_DOCUMENT_BYTES) {
      throw new ResourceLimitError(
        `decoded document streams exceed ${MAX_DECODED_DOCUMENT_BYTES} bytes`,
      );
    }
  }
}
