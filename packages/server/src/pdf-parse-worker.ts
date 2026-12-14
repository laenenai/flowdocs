import {parentPort} from 'node:worker_threads';

import {parsePdfCore} from './pdf-parse-core.mjs';

if (parentPort === null) {
  throw new Error('PDF parse worker must run in a worker thread');
}

const port = parentPort;
port.once('message', async ({bytes, limits}) => {
  try {
    port.postMessage(await parsePdfCore(bytes, limits));
  } catch (error) {
    port.postMessage({
      ok: false,
      code: 'PDF_PARSE_WORKER_ERROR',
      message: error instanceof Error ? error.message : 'PDF worker failed',
    });
  }
});
