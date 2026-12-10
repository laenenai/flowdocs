#!/usr/bin/env node
// Runs the gate corpus at three tile sizes without replacing the gate artifact.
// Prerequisite: node scripts/pdfium/fetch-pdfium.mjs and the generated corpus.
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  DEFAULT_TILE_SIZE_DEVICE_PX,
  loadColdFacade,
  loadFixtures,
  measureRenderTopology,
  ROOT,
  roundMs,
  runBenchmark,
  TILES_PER_FIXTURE,
} from './bench-lib.mjs';

const REPORT_PATH = resolve(ROOT, 'reports/pdfium-wasm-tile-experiment.json');
const TILE_SIZES = [256, 384, DEFAULT_TILE_SIZE_DEVICE_PX];
const RUNS_PER_SIZE = 2;
const TOPOLOGY_FIXTURES = ['image-png-large', 'un-wpp-2024'];

function roundedRatio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return roundMs(numerator / denominator);
}

export function classifyScaling(scaleRatio256To512) {
  if (!Number.isFinite(scaleRatio256To512)) {
    return {hypothesis: 'unclassified', classification: 'missing measurements'};
  }
  if (scaleRatio256To512 >= 2.5) {
    return {hypothesis: 'H1', classification: 'fill-bound (ratio >= 2.5)'};
  }
  if (scaleRatio256To512 <= 1.5) {
    return {hypothesis: 'H2', classification: 'decode/overhead-bound (ratio <= 1.5)'};
  }
  return {hypothesis: 'inconclusive', classification: 'between the H1 and H2 criteria'};
}

function sampleCount(report) {
  return report.fixtures.reduce((total, fixture) => total + fixture.tileCount, 0);
}

export function buildExperimentReport(runRecords, renderTopology) {
  const sizes = [...new Set(runRecords.map((record) => record.tileDevicePixels))].sort((a, b) => a - b);
  const selected = new Map();
  for (const tileDevicePixels of sizes) {
    const candidates = runRecords.filter((record) => record.tileDevicePixels === tileDevicePixels);
    selected.set(tileDevicePixels, candidates.reduce((best, record) => (
      record.report.tileP95Ms < best.report.tileP95Ms ? record : best
    )));
  }
  const fixture256 = new Map(selected.get(256)?.report.fixtures.map((fixture) => [fixture.id, fixture]));
  const fixture512 = new Map(selected.get(512)?.report.fixtures.map((fixture) => [fixture.id, fixture]));

  return {
    configuration: {
      dpi: 144,
      tileDevicePixels: sizes,
      runsPerSize: RUNS_PER_SIZE,
      tileRendersPerFixture: TILES_PER_FIXTURE,
      selection: 'each size summary and its per-fixture metrics come from that size\'s minimum overall tileP95Ms run',
      scaleRatio256To512: 'minimum-p95-run fixture p95 at 512 divided by minimum-p95-run fixture p95 at 256',
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      noise: 'two complete runs per size on a shared macOS arm64 host; both runs and the minimum p95 are retained',
    },
    sizes: sizes.map((tileDevicePixels) => {
      const chosen = selected.get(tileDevicePixels);
      const candidates = runRecords.filter((record) => record.tileDevicePixels === tileDevicePixels);
      return {
        tileDevicePixels,
        minimumP95Run: chosen.run,
        tileP50Ms: chosen.report.tileP50Ms,
        tileP95Ms: chosen.report.tileP95Ms,
        sampleCount: sampleCount(chosen.report),
        runs: candidates.map((record) => ({
          run: record.run,
          tileP50Ms: record.report.tileP50Ms,
          tileP95Ms: record.report.tileP95Ms,
          sampleCount: sampleCount(record.report),
        })),
        fixtures: chosen.report.fixtures.map((fixture) => {
          const scaleRatio256To512 = roundedRatio(
            fixture512.get(fixture.id)?.tileP95Ms,
            fixture256.get(fixture.id)?.tileP95Ms,
          );
          return {
            id: fixture.id,
            path: fixture.path,
            status: fixture.status,
            tileP50Ms: fixture.tileP50Ms,
            tileP95Ms: fixture.tileP95Ms,
            tileCount: fixture.tileCount,
            scaleRatio256To512,
            classification: classifyScaling(scaleRatio256To512),
          };
        }),
      };
    }),
    runs: runRecords.map((record) => ({
      run: record.run,
      tileDevicePixels: record.tileDevicePixels,
      ...record.report,
      sampleCount: sampleCount(record.report),
    })),
    renderTopology,
  };
}

async function main() {
  const fixtures = loadFixtures();
  const runRecords = [];
  for (const tileDevicePixels of TILE_SIZES) {
    for (let run = 1; run <= RUNS_PER_SIZE; run++) {
      const report = await runBenchmark({tileDevicePixels, fixtures});
      runRecords.push({run, tileDevicePixels, report});
      const failures = report.fixtures.filter((fixture) => fixture.status === 'failed').length;
      console.log(
        `tile=${tileDevicePixels} run=${run}: p50=${report.tileP50Ms ?? 'n/a'}ms ` +
        `p95=${report.tileP95Ms ?? 'n/a'}ms samples=${sampleCount(report)} failures=${failures}`,
      );
    }
  }

  const facade = await loadColdFacade();
  const renderTopology = TOPOLOGY_FIXTURES.map((id) => {
    const fixture = fixtures.find((candidate) => candidate.id === id);
    if (!fixture) throw new Error(`topology fixture missing from provenance: ${id}`);
    const result = measureRenderTopology(fixture, facade);
    console.log(
      `topology ${id}: full+slice=${result.estimatedFullPagePlusSliceMs}ms ` +
      `20 tiles=${result.tileGrid.perTileRerenderMs}ms`,
    );
    return result;
  });

  const experiment = buildExperimentReport(runRecords, renderTopology);
  mkdirSync(dirname(REPORT_PATH), {recursive: true});
  writeFileSync(REPORT_PATH, `${JSON.stringify(experiment, null, 2)}\n`);
  console.log(`report: ${REPORT_PATH}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
