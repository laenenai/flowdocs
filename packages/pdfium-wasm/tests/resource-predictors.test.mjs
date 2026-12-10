import {describe, expect, test} from 'vitest';
import {
  DecodeError,
  ResourceLimitError,
  applyPredictorBounded,
} from '../js/decoders.mjs';

function parameters(predictor, columns = 4) {
  return {predictor, colors: 1, bitsPerComponent: 8, columns};
}

function pngRows(firstFilter, firstEncoded, secondFilter, secondEncoded) {
  return Uint8Array.from([
    firstFilter, ...firstEncoded,
    secondFilter, ...secondEncoded,
  ]);
}

const FIRST = [10, 20, 30, 40];
const SECOND = [15, 25, 35, 45];

describe('bounded PDF predictor reconstruction', () => {
  test.each([
    [10, 0, FIRST, 0, SECOND],
    [11, 1, [10, 10, 10, 10], 1, [15, 10, 10, 10]],
    [12, 2, FIRST, 2, [5, 5, 5, 5]],
    [13, 3, [10, 15, 20, 25], 3, [10, 8, 8, 8]],
    [14, 4, [10, 10, 10, 10], 4, [5, 5, 5, 5]],
  ])('reconstructs PNG predictor %i', (predictor, firstFilter, first, secondFilter, second) => {
    const result = applyPredictorBounded(
      pngRows(firstFilter, first, secondFilter, second),
      parameters(predictor),
      1024,
    );
    expect([...result]).toEqual([...FIRST, ...SECOND]);
  });

  test('accepts PNG optimum with a filter selected independently per row', () => {
    const result = applyPredictorBounded(
      pngRows(0, FIRST, 2, [5, 5, 5, 5]),
      parameters(15),
      1024,
    );
    expect([...result]).toEqual([...FIRST, ...SECOND]);
  });

  test('reconstructs TIFF rows independently with 8-bit samples', () => {
    const encoded = Uint8Array.from([10, 10, 10, 10, 15, 10, 10, 10]);
    expect([...applyPredictorBounded(encoded, parameters(2), 1024)])
      .toEqual([...FIRST, ...SECOND]);
  });

  test('reconstructs TIFF 16-bit and packed one-bit samples', () => {
    expect([...applyPredictorBounded(
      Uint8Array.from([0, 10, 0, 10, 0, 10, 0, 10]),
      {predictor: 2, colors: 1, bitsPerComponent: 16, columns: 4},
      1024,
    )]).toEqual([0, 10, 0, 20, 0, 30, 0, 40]);
    expect([...applyPredictorBounded(
      Uint8Array.from([0x5e]),
      {predictor: 2, colors: 1, bitsPerComponent: 1, columns: 8},
      1024,
    )]).toEqual([0x6b]);
  });

  test('rejects malformed rows and unknown predictors', () => {
    expect(() => applyPredictorBounded(Uint8Array.of(2, 1, 2), parameters(12), 1024))
      .toThrow(DecodeError);
    expect(() => applyPredictorBounded(Uint8Array.of(9, 1), parameters(12), 1024))
      .toThrow(DecodeError);
    expect(() => applyPredictorBounded(Uint8Array.of(1), parameters(3), 1024))
      .toThrow(DecodeError);
  });

  test('enforces the output cap before reconstruction', () => {
    expect(() => applyPredictorBounded(pngRows(0, FIRST, 0, SECOND), parameters(10), 7))
      .toThrow(ResourceLimitError);
  });
});
