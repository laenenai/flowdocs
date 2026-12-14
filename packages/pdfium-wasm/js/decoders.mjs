// Browser-safe, output-bounded PDF stream codecs. These functions never trust
// decoded lengths supplied by a document and never allocate an image bitmap.
const DEFAULT_STREAM_CAP = 64 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 64_000_000;
// PDFium materializes images as at least a 4-byte-per-pixel bitmap regardless
// of the source's 1/2/4/8/16-bit samples. Charge that allocation rather than
// the compressed sample bytes.
export const IMAGE_BITMAP_BYTES_PER_PIXEL = 4;

export class ResourceLimitError extends RangeError {
  constructor(detail) {
    super(`ResourceLimitExceeded: ${detail}`);
    this.name = 'ResourceLimitError';
    this.code = 'ResourceLimitExceeded';
  }
}

export class DecodeError extends Error {
  constructor(detail) {
    super(detail);
    this.name = 'DecodeError';
    this.code = 'DecodeError';
  }
}

function malformed(message) {
  throw new DecodeError(message);
}

class BoundedOutput {
  constructor(cap, onOutput) {
    if (!Number.isSafeInteger(cap) || cap < 0) malformed('decoder output cap is invalid');
    this.cap = cap;
    this.onOutput = onOutput;
    this.length = 0;
    this.bytes = new Uint8Array(Math.min(cap, 64 * 1024));
  }

  reserve(amount) {
    if (this.onOutput !== undefined) this.onOutput(amount);
    if (!Number.isSafeInteger(amount) || amount < 0 || this.length + amount > this.cap) {
      throw new ResourceLimitError(`decoded stream exceeds ${this.cap} bytes`);
    }
    const required = this.length + amount;
    if (required <= this.bytes.length) return;
    let size = Math.max(1, this.bytes.length);
    while (size < required) size = Math.min(this.cap, size * 2);
    const grown = new Uint8Array(size);
    grown.set(this.bytes);
    this.bytes = grown;
  }

  byte(value) {
    this.reserve(1);
    this.bytes[this.length++] = value;
  }

  write(value) {
    this.reserve(value.byteLength);
    this.bytes.set(value, this.length);
    this.length += value.byteLength;
  }

  finish() {
    return this.bytes.slice(0, this.length);
  }
}

export function decodeFlateBounded(input, cap = DEFAULT_STREAM_CAP, pako, onOutput) {
  const output = new BoundedOutput(cap, onOutput);
  const inflater = new pako.Inflate({chunkSize: 64 * 1024});
  inflater.onData = (chunk) => output.write(chunk);
  let completed;
  try {
    completed = inflater.push(input, true);
  } catch (error) {
    if (error instanceof ResourceLimitError) throw error;
    malformed(inflater.msg || error?.message || 'invalid or incomplete Flate stream');
  }
  if (!completed || inflater.err !== 0 || !inflater.ended) {
    malformed(inflater.msg || 'invalid or incomplete Flate stream');
  }
  return output.finish();
}

function asciiWhitespace(byte) {
  return byte === 0 || byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32;
}

export function decodeAsciiHexBounded(input, cap = DEFAULT_STREAM_CAP, onOutput) {
  const output = new BoundedOutput(cap, onOutput);
  let high = -1;
  let ended = false;
  for (const byte of input) {
    if (asciiWhitespace(byte)) continue;
    if (byte === 62) {
      ended = true;
      break;
    }
    const digit = byte >= 48 && byte <= 57
      ? byte - 48
      : byte >= 65 && byte <= 70
        ? byte - 55
        : byte >= 97 && byte <= 102
          ? byte - 87
          : -1;
    if (digit < 0) malformed('invalid ASCIIHexDecode byte');
    if (high < 0) high = digit;
    else {
      output.byte((high << 4) | digit);
      high = -1;
    }
  }
  if (!ended) malformed('ASCIIHexDecode has no > terminator');
  if (high >= 0) output.byte(high << 4);
  return output.finish();
}

export function decodeAscii85Bounded(input, cap = DEFAULT_STREAM_CAP, onOutput) {
  const output = new BoundedOutput(cap, onOutput);
  const group = [];
  let position = 0;
  while (position < input.length && asciiWhitespace(input[position])) position++;
  if (input[position] === 60 && input[position + 1] === 126) position += 2;
  let ended = false;
  for (; position < input.length; position++) {
    const byte = input[position];
    if (asciiWhitespace(byte)) continue;
    if (byte === 126 && input[position + 1] === 62) {
      ended = true;
      break;
    }
    if (byte === 122) {
      if (group.length !== 0) malformed('ASCII85Decode z occurs inside a group');
      output.write(new Uint8Array(4));
      continue;
    }
    if (byte < 33 || byte > 117) malformed('invalid ASCII85Decode byte');
    group.push(byte - 33);
    if (group.length === 5) {
      let value = 0;
      for (const digit of group) value = value * 85 + digit;
      if (value > 0xffffffff) malformed('ASCII85Decode group overflows 32 bits');
      output.write(Uint8Array.of(
        value >>> 24,
        (value >>> 16) & 0xff,
        (value >>> 8) & 0xff,
        value & 0xff,
      ));
      group.length = 0;
    }
  }
  if (!ended) malformed('ASCII85Decode has no ~> terminator');
  if (group.length === 1) malformed('ASCII85Decode final group has one digit');
  if (group.length > 1) {
    const count = group.length;
    while (group.length < 5) group.push(84);
    let value = 0;
    for (const digit of group) value = value * 85 + digit;
    if (value > 0xffffffff) malformed('ASCII85Decode final group overflows 32 bits');
    const decoded = Uint8Array.of(
      value >>> 24,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    );
    output.write(decoded.subarray(0, count - 1));
  }
  return output.finish();
}

export function decodeLzwBounded(input, cap = DEFAULT_STREAM_CAP, earlyChange = 1, onOutput) {
  const output = new BoundedOutput(cap, onOutput);
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint16Array(4096);
  for (let code = 0; code < 256; code++) suffix[code] = code;

  let bitPosition = 0;
  let width = 9;
  let nextCode = 258;
  let previous = -1;
  let cleared = false;
  let ended = false;

  function firstByte(code) {
    if (code < 0 || code >= nextCode || code === 256 || code === 257) {
      malformed('invalid LZW dictionary reference');
    }
    while (code >= 258) code = prefix[code];
    return code;
  }

  function writeCode(code) {
    const first = firstByte(code);
    let depth = 0;
    while (code >= 258) {
      stack[depth++] = suffix[code];
      code = prefix[code];
      if (depth >= stack.length) malformed('cyclic or oversized LZW dictionary entry');
    }
    output.byte(code);
    while (depth > 0) output.byte(stack[--depth]);
    return first;
  }

  while (bitPosition + width <= input.byteLength * 8) {
    let code = 0;
    for (let index = 0; index < width; index++) {
      const position = bitPosition++;
      code = (code << 1) | ((input[position >>> 3] >>> (7 - (position & 7))) & 1);
    }
    if (code === 256) {
      width = 9;
      nextCode = 258;
      previous = -1;
      cleared = true;
      continue;
    }
    if (!cleared) malformed('LZW stream does not begin with a clear code');
    if (code === 257) {
      ended = true;
      break;
    }

    let first;
    if (previous >= 0 && code === nextCode && nextCode < 4096) {
      first = firstByte(previous);
      writeCode(previous);
      output.byte(first);
      prefix[nextCode] = previous;
      suffix[nextCode] = first;
      previous = nextCode;
      nextCode++;
    } else {
      first = writeCode(code);
      if (previous >= 0 && nextCode < 4096) {
        prefix[nextCode] = previous;
        suffix[nextCode] = first;
        nextCode++;
      }
      previous = code;
    }

    if (previous >= 0 && nextCode < 4096 && nextCode + earlyChange >= (1 << width) && width < 12) {
      width++;
    }
  }
  if (!ended) malformed('invalid or incomplete LZW stream');
  return output.finish();
}

export function decodeRunLengthBounded(input, cap = DEFAULT_STREAM_CAP, onOutput) {
  const output = new BoundedOutput(cap, onOutput);
  let position = 0;
  while (position < input.length) {
    const length = input[position++];
    if (length === 128) return output.finish();
    if (length <= 127) {
      const count = length + 1;
      if (position + count > input.length) malformed('truncated RunLength literal');
      output.write(input.subarray(position, position + count));
      position += count;
    } else {
      if (position >= input.length) malformed('truncated RunLength repeated byte');
      const repeated = input[position++];
      const count = 257 - length;
      output.reserve(count);
      output.bytes.fill(repeated, output.length, output.length + count);
      output.length += count;
    }
  }
  return malformed('RunLength stream has no end marker');
}

export function applyPredictorBounded(input, parameters, cap = DEFAULT_STREAM_CAP, onOutput) {
  const {predictor, colors, columns, bitsPerComponent} = parameters;
  if (!Number.isSafeInteger(cap) || cap < 0) malformed('predictor output cap is invalid');
  if (predictor === 1) return input.slice();
  if (
    !Number.isSafeInteger(colors) || colors <= 0 ||
    !Number.isSafeInteger(columns) || columns <= 0 ||
    ![1, 2, 4, 8, 16].includes(bitsPerComponent)
  ) {
    malformed('invalid predictor Colors, Columns, or BitsPerComponent');
  }
  const bitsPerRow = columns * colors * bitsPerComponent;
  if (!Number.isSafeInteger(bitsPerRow) || bitsPerRow <= 0) {
    throw new ResourceLimitError('predictor row size is unrepresentable');
  }
  const rowBytes = Math.ceil(bitsPerRow / 8);
  if (rowBytes <= 0 || (input.length > 0 && rowBytes > cap)) {
    throw new ResourceLimitError(`predictor rows exceed ${cap} bytes`);
  }

  if (predictor === 2) {
    if (input.length % rowBytes !== 0) malformed('TIFF predictor has a partial row');
    if (input.length > cap) throw new ResourceLimitError(`predictor output exceeds ${cap} bytes`);
    const output = input.slice();
    const mask = (1 << bitsPerComponent) - 1;
    const read = (row, sample) => {
      const bit = sample * bitsPerComponent;
      let value = 0;
      for (let index = 0; index < bitsPerComponent; index++) {
        const position = row * rowBytes * 8 + bit + index;
        value = (value << 1) | ((output[position >>> 3] >>> (7 - (position & 7))) & 1);
      }
      return value;
    };
    const write = (row, sample, value) => {
      const bit = sample * bitsPerComponent;
      for (let index = 0; index < bitsPerComponent; index++) {
        const position = row * rowBytes * 8 + bit + index;
        const bitValue = (value >>> (bitsPerComponent - index - 1)) & 1;
        output[position >>> 3] = bitValue
          ? output[position >>> 3] | (1 << (7 - (position & 7)))
          : output[position >>> 3] & ~(1 << (7 - (position & 7)));
      }
    };
    const rows = input.length / rowBytes;
    for (let row = 0; row < rows; row++) {
      for (let column = 1; column < columns; column++) {
        for (let color = 0; color < colors; color++) {
          const sample = column * colors + color;
          write(row, sample, (read(row, sample) + read(row, sample - colors)) & mask);
        }
      }
      if (onOutput !== undefined) onOutput(rowBytes);
    }
    return output;
  }

  if (!Number.isSafeInteger(predictor) || predictor < 10 || predictor > 15) {
    malformed(`unsupported predictor ${predictor}`);
  }
  const encodedRowBytes = rowBytes + 1;
  if (input.length % encodedRowBytes !== 0) malformed('PNG predictor has a partial row');
  const rows = input.length / encodedRowBytes;
  const expectedEncodedBytes = rows * encodedRowBytes;
  const decodedBytes = rows * rowBytes;
  if (
    !Number.isSafeInteger(expectedEncodedBytes) || !Number.isSafeInteger(decodedBytes) ||
    expectedEncodedBytes > cap || decodedBytes > cap
  ) {
    throw new ResourceLimitError(`predictor output exceeds ${cap} bytes`);
  }
  const output = new Uint8Array(decodedBytes);
  const bytesPerPixel = Math.ceil(colors * bitsPerComponent / 8);
  for (let row = 0; row < rows; row++) {
    const filter = input[row * encodedRowBytes];
    if (filter > 4 || (predictor !== 15 && filter !== predictor - 10)) {
      malformed(`invalid PNG predictor row filter ${filter}`);
    }
    for (let column = 0; column < rowBytes; column++) {
      const encoded = input[row * encodedRowBytes + 1 + column];
      const outputAt = row * rowBytes + column;
      const left = column >= bytesPerPixel ? output[outputAt - bytesPerPixel] : 0;
      const up = row > 0 ? output[outputAt - rowBytes] : 0;
      const upLeft = row > 0 && column >= bytesPerPixel
        ? output[outputAt - rowBytes - bytesPerPixel]
        : 0;
      let prediction = 0;
      if (filter === 1) prediction = left;
      else if (filter === 2) prediction = up;
      else if (filter === 3) prediction = Math.floor((left + up) / 2);
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const leftDistance = Math.abs(estimate - left);
        const upDistance = Math.abs(estimate - up);
        const upLeftDistance = Math.abs(estimate - upLeft);
        prediction = leftDistance <= upDistance && leftDistance <= upLeftDistance
          ? left
          : upDistance <= upLeftDistance ? up : upLeft;
      }
      output[outputAt] = (encoded + prediction) & 0xff;
    }
    if (onOutput !== undefined) onOutput(rowBytes);
  }
  return output;
}

function resolved(entries, key, resolve) {
  const value = entries.get(key);
  return value !== undefined && resolve ? resolve(value) : value;
}

function imageNumber(entries, key, resolve, fallback) {
  const value = resolved(entries, key, resolve);
  if (value === undefined && fallback !== undefined) return fallback;
  if (value?.type !== 'number' || !Number.isSafeInteger(value.value) || value.value <= 0) {
    throw new ResourceLimitError(`image /${key} is not a positive safe integer`);
  }
  return value.value;
}

function imageComponents(entries, resolve) {
  const colorSpace = resolved(entries, 'ColorSpace', resolve);
  if (colorSpace?.type === 'name') {
    if (colorSpace.value === 'DeviceGray' || colorSpace.value === 'G') return 1;
    if (colorSpace.value === 'DeviceRGB' || colorSpace.value === 'RGB') return 3;
    if (colorSpace.value === 'DeviceCMYK' || colorSpace.value === 'CMYK') return 4;
  }
  if (colorSpace?.type === 'array' && colorSpace.values.length > 0) {
    const family = resolve ? resolve(colorSpace.values[0]) : colorSpace.values[0];
    if (family?.type !== 'name') return 4;
    if (family.value === 'Indexed' || family.value === 'I' || family.value === 'Separation') return 1;
    if (family.value === 'DeviceN' && colorSpace.values.length > 1) {
      const names = resolve ? resolve(colorSpace.values[1]) : colorSpace.values[1];
      if (names?.type !== 'array' || names.values.length === 0) {
        throw new ResourceLimitError('DeviceN color space has no component names array');
      }
      return names.values.length;
    }
    if (family.value === 'ICCBased' && colorSpace.values.length > 1) {
      const profile = resolve ? resolve(colorSpace.values[1]) : colorSpace.values[1];
      const components = imageNumber(profile?.entries ?? new Map(), 'N', resolve, 3);
      return components === 1 || components === 3 || components === 4 ? components : 4;
    }
  }
  return 4;
}

function checkedImageSize(width, height, bitsPerComponent, components, budgets) {
  const pixels = width * height;
  const streamCap = budgets.streamCap ?? DEFAULT_STREAM_CAP;
  const pixelCap = budgets.pixelCap ?? MAX_IMAGE_PIXELS;
  if (!Number.isSafeInteger(pixels) || pixels > pixelCap) {
    throw new ResourceLimitError(`image pixel count exceeds ${pixelCap}`);
  }
  const sourceBytes = height * Math.ceil(width * bitsPerComponent * components / 8);
  if (!Number.isSafeInteger(sourceBytes) || sourceBytes <= 0 || sourceBytes > streamCap) {
    throw new ResourceLimitError(`decoded image exceeds ${streamCap} bytes`);
  }
  const decodedBytes = pixels * IMAGE_BITMAP_BYTES_PER_PIXEL;
  if (!Number.isSafeInteger(decodedBytes) || decodedBytes <= 0) {
    throw new ResourceLimitError('image bitmap size is not a safe integer');
  }
  return {sourceBytes, decodedBytes};
}

export function accountImageXObject(dict, budgets = {}) {
  if (dict?.type !== 'dict' || !(dict.entries instanceof Map)) {
    throw new ResourceLimitError('image XObject has no valid dictionary');
  }
  const resolve = budgets.resolve;
  const entries = dict.entries;
  const mask = resolved(entries, 'ImageMask', resolve);
  const imageMask = mask?.type === 'keyword'
    ? mask.value === 'true'
    : mask?.value === true;
  const width = imageNumber(entries, 'Width', resolve);
  const height = imageNumber(entries, 'Height', resolve);
  const bitsPerComponent = imageMask ? 1 : imageNumber(entries, 'BitsPerComponent', resolve, 8);
  const components = imageMask ? 1 : imageComponents(entries, resolve);
  return checkedImageSize(width, height, bitsPerComponent, components, budgets);
}

const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegStartOfFrame(input) {
  if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8) {
    malformed('DCT stream has no JPEG SOI marker');
  }
  let position = 2;
  while (position + 3 < input.length) {
    if (input[position] !== 0xff) malformed('DCT stream has an invalid JPEG marker prefix');
    while (position < input.length && input[position] === 0xff) position++;
    if (position >= input.length) break;
    const marker = input[position++];
    if (marker === 0x00) malformed('DCT stream has stuffed data before SOF');
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (position + 1 >= input.length) malformed('DCT stream has a truncated JPEG segment');
    const length = (input[position] << 8) | input[position + 1];
    if (length < 2 || position + length > input.length) {
      malformed('DCT stream has an invalid JPEG segment length');
    }
    if (JPEG_SOF.has(marker)) {
      if (length < 8 || position + 7 >= input.length) malformed('DCT SOF segment is truncated');
      const precision = input[position + 2];
      const height = (input[position + 3] << 8) | input[position + 4];
      const width = (input[position + 5] << 8) | input[position + 6];
      const components = input[position + 7];
      if (
        !Number.isSafeInteger(precision) || precision <= 0 ||
        width <= 0 || height <= 0 || components <= 0 || length !== 8 + 3 * components
      ) {
        malformed('DCT SOF has invalid dimensions or component layout');
      }
      return {width, height, precision, components};
    }
    if (marker === 0xda || marker === 0xd9) break;
    position += length;
  }
  return malformed('DCT stream ends before a supported SOF segment');
}

export function accountDctImage(dict, budgets = {}, input) {
  if (dict?.type !== 'dict' || !(dict.entries instanceof Map)) {
    return malformed('DCT image has no dictionary');
  }
  const frame = jpegStartOfFrame(input);
  const resolve = budgets.resolve;
  for (const [key, actual] of [
    ['Width', frame.width], ['Height', frame.height], ['BitsPerComponent', frame.precision],
  ]) {
    if (dict.entries.has(key) && imageNumber(dict.entries, key, resolve) !== actual) {
      return malformed(`DCT /${key} disagrees with JPEG SOF`);
    }
  }
  const mask = resolved(dict.entries, 'ImageMask', resolve);
  if (mask?.value === true || mask?.value === 'true') {
    return malformed('DCT cannot be an image mask');
  }
  if (dict.entries.has('ColorSpace')) {
    const components = imageComponents(dict.entries, resolve);
    if (components !== frame.components) malformed('DCT /ColorSpace disagrees with JPEG SOF');
  }
  return checkedImageSize(
    frame.width,
    frame.height,
    frame.precision,
    frame.components,
    budgets,
  );
}
