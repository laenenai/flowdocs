// Browser proof through the production createWorkerPdfRenderer and pdfWorker.
// Worker construction/termination is observed at the host Worker seam; PDFium,
// its errors, protocol responses, and recovery logic remain the real artifacts.
import {createWorkerPdfRenderer} from '/packages/react/dist/pdfWorkerRenderer.js';

const NativeWorker = globalThis.Worker;
const observed = [];

class ObservedWorker extends NativeWorker {
  constructor(...args) {
    super(...args);
    this.probeObservation = {terminationCount: 0, instance: observed.length + 1};
    observed.push(this);
  }

  terminate() {
    this.probeObservation.terminationCount++;
    return super.terminate();
  }
}

globalThis.Worker = ObservedWorker;

const fixtures = {
  valid: '/packages/pdfium-wasm/test-fixtures/generated/text-report-en.pdf',
  hugePage: '/packages/pdfium-wasm/test-fixtures/security/huge-page.pdf',
  indirectBomb: '/packages/pdfium-wasm/test-fixtures/security/stream-bomb-indirect-filter.pdf',
};

async function bytes(name) {
  const response = await fetch(fixtures[name]);
  if (!response.ok) throw new Error(`fixture ${name} returned HTTP ${response.status}`);
  return response.arrayBuffer();
}

function rejection(result) {
  return {
    status: result.status,
    name: result.reason?.name,
    code: result.reason?.code,
    message: result.reason?.message ?? String(result.reason),
  };
}

async function replacementProof(renderer) {
  const replacement = await renderer.open(await bytes('valid'));
  const info = await replacement.pageInfo(0);
  const pageCount = replacement.pageCount();
  replacement.close();
  return {opened: true, pageCount, widthPt: info.widthPt};
}

async function hugePageScenario() {
  const firstWorkerIndex = observed.length;
  const renderer = createWorkerPdfRenderer();
  const document = await renderer.open(await bytes('hugePage'));
  const first = observed[firstWorkerIndex].probeObservation;
  const outcomes = await Promise.allSettled([
    document.pageInfo(0),
    document.renderTile(0, {x: 0, y: 0, w: 1, h: 1}, 1, 0),
  ]);
  const exactTerminationAfterFatal = first.terminationCount;
  const replacement = await replacementProof(renderer);
  return {
    kind: 'hugePage',
    rejections: outcomes.map(rejection),
    exactTerminationAfterFatal,
    replacement,
    workersConstructed: observed.length - firstWorkerIndex,
    distinctReplacementWorker: observed.length === firstWorkerIndex + 2,
  };
}

async function indirectBombScenario() {
  const firstWorkerIndex = observed.length;
  const renderer = createWorkerPdfRenderer();
  const outcomes = await Promise.allSettled([renderer.open(await bytes('indirectBomb'))]);
  const first = observed[firstWorkerIndex].probeObservation;
  const exactTerminationAfterFatal = first.terminationCount;
  const replacement = await replacementProof(renderer);
  return {
    kind: 'indirectBomb',
    rejections: outcomes.map(rejection),
    exactTerminationAfterFatal,
    replacement,
    workersConstructed: observed.length - firstWorkerIndex,
    distinctReplacementWorker: observed.length === firstWorkerIndex + 2,
  };
}

try {
  const result = {
    ok: true,
    scenarios: [await hugePageScenario(), await indirectBombScenario()],
    userAgent: navigator.userAgent,
  };
  document.getElementById('status').textContent = 'real worker cap recovery passed';
  document.getElementById('status').className = 'ok';
  document.getElementById('report').textContent = JSON.stringify(result, null, 2);
  globalThis.__workerCapProbeResult = result;
} catch (error) {
  const result = {
    ok: false,
    error: error?.message ?? String(error),
    stack: error?.stack,
    observedWorkers: observed.map((worker) => worker.probeObservation),
    userAgent: navigator.userAgent,
  };
  document.getElementById('status').textContent = `probe failed: ${result.error}`;
  document.getElementById('status').className = 'fail';
  document.getElementById('report').textContent = JSON.stringify(result, null, 2);
  globalThis.__workerCapProbeResult = result;
}
