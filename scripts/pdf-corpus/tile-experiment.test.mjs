import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sliceFullPageTiles, tileSizeFromEnv} from './bench-lib.mjs';
import {buildExperimentReport, classifyScaling} from './tile-experiment.mjs';

test('PDF_TILE_PX defaults to 512 and accepts positive integer sizes', () => {
  assert.equal(tileSizeFromEnv({}), 512);
  assert.equal(tileSizeFromEnv({PDF_TILE_PX: ''}), 512);
  assert.equal(tileSizeFromEnv({PDF_TILE_PX: '384'}), 384);
  assert.throws(() => tileSizeFromEnv({PDF_TILE_PX: '0'}), /positive integer/);
  assert.throws(() => tileSizeFromEnv({PDF_TILE_PX: '256.5'}), /positive integer/);
});

test('client-side slicing copies the requested bottom-left-origin clips', () => {
  // Four rows, each containing the RGBA pixel values 0..3, 4..7, 8..11, 12..15.
  const rgba = new Uint8Array(4 * 4 * 4);
  for (let pixel = 0; pixel < 16; pixel++) rgba.fill(pixel, pixel * 4, pixel * 4 + 4);
  const slices = sliceFullPageTiles(rgba, 4, 4, [{x: 1, y: 1, w: 2, h: 2}], 1);
  assert.equal(slices.length, 1);
  assert.deepEqual([...slices[0]].filter((_, index) => index % 4 === 0), [5, 6, 9, 10]);
});

test('scaling classification follows area and near-unity criteria', () => {
  assert.equal(classifyScaling(4).hypothesis, 'H1');
  assert.equal(classifyScaling(1).hypothesis, 'H2');
  assert.equal(classifyScaling(2).hypothesis, 'inconclusive');
  assert.equal(classifyScaling(null).hypothesis, 'unclassified');
});

test('report retains both runs and selects the minimum-p95 run per size', () => {
  const reportFor = (tileP95Ms, fixtureP95) => ({
    coldStartMs: 1,
    firstPageMs: 1,
    tileP50Ms: 1,
    tileP95Ms,
    wasmHeapBytes: 1,
    fixtures: [{
      id: 'fixture-a',
      path: 'fixture-a.pdf',
      status: 'ok',
      tileP50Ms: fixtureP95 / 2,
      tileP95Ms: fixtureP95,
      tileCount: 20,
    }],
    configuration: {dpi: 144, tileDevicePixels: 512, tileRendersPerFixture: 20},
  });
  const runs = [
    {run: 1, tileDevicePixels: 256, report: {...reportFor(11, 10), configuration: {dpi: 144, tileDevicePixels: 256}}},
    {run: 2, tileDevicePixels: 256, report: {...reportFor(10, 8), configuration: {dpi: 144, tileDevicePixels: 256}}},
    {run: 1, tileDevicePixels: 512, report: reportFor(32, 32)},
    {run: 2, tileDevicePixels: 512, report: reportFor(34, 34)},
  ];
  const result = buildExperimentReport(runs, []);
  assert.equal(result.runs.length, 4);
  assert.equal(result.sizes[0].tileP95Ms, 10);
  assert.equal(result.sizes[0].sampleCount, 20);
  assert.equal(result.sizes[0].fixtures[0].scaleRatio256To512, 4);
  assert.equal(result.sizes[0].fixtures[0].classification.hypothesis, 'H1');
});
