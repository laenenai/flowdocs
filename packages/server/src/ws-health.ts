import {createServer, type Server, type ServerResponse} from 'node:http';

import type {Readiness, ReadinessResult} from './readiness.js';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

/**
 * A minimal HTTP listener for the collaboration instance's health surface,
 * kept separate from the API server so an ingress can health-check
 * WebSocket readiness (`/ws/ready`) independently of API readiness
 * (`/api/ready`). Returns the server so the caller can close it during
 * shutdown.
 */
export function startWsHealthServer(input: {
  port: number;
  readiness: Readiness;
}): Promise<Server> {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (req.method === 'GET' && path === '/ws/health') {
        // Liveness only: no dependency checks, so the process is not
        // restarted while it is merely draining or degraded.
        sendJson(res, 200, {ok: true});
        return;
      }
      if (req.method === 'GET' && path === '/ws/ready') {
        const result: ReadinessResult = await input.readiness.websocket();
        sendJson(res, result.ready ? 200 : 503, result);
        return;
      }
      sendJson(res, 404, {error: 'Not found'});
    } catch {
      // Readiness probes never throw by contract; this guards the listener
      // itself against an unexpected failure.
      sendJson(res, 503, {ready: false, checks: {}});
    }
  });

  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(input.port, () => {
      server.removeListener('error', onError);
      resolve(server);
    });
  });
}
