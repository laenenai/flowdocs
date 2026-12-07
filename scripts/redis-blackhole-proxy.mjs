#!/usr/bin/env node
/**
 * Redis delivery-blackhole proxy for the chaos harness (review I8).
 *
 * The redis-blackhole chaos mode used `docker pause`: the Redis process
 * freezes, so PING fails too — that proves the fence reacts to a dead
 * transport, not to the designed failure (a subscription that stops
 * DELIVERING while PING still succeeds). This proxy produces the real
 * injection:
 *
 *   Forward mode: a transparent bidirectional RESP proxy. PING, AUTH,
 *   SUBSCRIBE, PUBLISH — everything flows, replies flow back.
 *
 *   Blackhole mode: the control plane still works — PING answers PONG,
 *   AUTH/SELECT/SUBSCRIBE confirmations arrive, so every client (the
 *   instances' heartbeat pair and the Hocuspocus extension) sees a
 *   perfectly healthy connection — while DELIVERY is dead: PUBLISH
 *   commands are swallowed (answered with a synthetic :0 "delivered to
 *   zero receivers" instead of reaching the server) and pub/sub push
 *   frames (message/pmessage) from the server are dropped, so no
 *   subscriber ever receives anything.
 *
 * Control: an HTTP endpoint (CONTROL_PORT) — GET /blackhole/on,
 * GET /blackhole/off, GET /status — so the harness can flip the
 * injection from outside via `docker exec ... node -e fetch(...)` or a
 * published port, and assert "PING still succeeds" through the same
 * proxy the instances use.
 *
 * RESP framing notes: client commands are multibulk arrays (ioredis);
 * the parser is generic enough for any frame type on the server->client
 * direction (simple/bulk/int/error/array, nested arrays) because
 * replies like COMMAND DOCS are arrays of arrays.
 */
import net from 'node:net';
import http from 'node:http';

const LISTEN_PORT = Number(process.env.LISTEN_PORT ?? 6380);
const CONTROL_PORT = Number(process.env.CONTROL_PORT ?? 6381);
const UPSTREAM_HOST = process.env.UPSTREAM_HOST ?? 'redis';
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT ?? 6379);

let blackhole = false;

// ---------------------------------------------------------------------------
// Minimal incremental RESP framing.
// ---------------------------------------------------------------------------

/**
 * Tries to parse one RESP frame from `buffer` starting at `offset`.
 * Returns {value, next, isPush} or null when more bytes are needed.
 * `isPush` marks server->client pub/sub pushes (arrays whose first bulk
 * element is message/pmessage).
 */
function parseFrame(buffer, offset) {
  if (offset >= buffer.length) {
    return null;
  }
  const type = buffer.toString('latin1', offset, offset + 1);
  const lineEnd = buffer.indexOf('\r\n', offset);
  if (lineEnd === -1) {
    return null;
  }
  const line = buffer.toString('latin1', offset + 1, lineEnd);
  if (type === '+' || type === '-' || type === ':') {
    return {next: lineEnd + 2, isPush: false};
  }
  if (type === '$') {
    const length = Number(line);
    if (length === -1) {
      return {next: lineEnd + 2, isPush: false};
    }
    const start = lineEnd + 2;
    if (buffer.length < start + length + 2) {
      return null;
    }
    return {next: start + length + 2, isPush: false};
  }
  if (type === '*') {
    const count = Number(line);
    if (count === -1) {
      return {next: lineEnd + 2, isPush: false};
    }
    let cursor = lineEnd + 2;
    let firstBulk = null;
    for (let i = 0; i < count; i += 1) {
      const parsed = parseFrame(buffer, cursor);
      if (parsed === null) {
        return null;
      }
      if (i === 0) {
        // The first element of a push frame is a bulk "message"/"pmessage".
        if (buffer.toString('latin1', cursor, cursor + 1) === '$') {
          const innerEnd = buffer.indexOf('\r\n', cursor);
          const innerLength = Number(buffer.toString('latin1', cursor + 1, innerEnd));
          firstBulk = buffer.toString('utf8', innerEnd + 2, innerEnd + 2 + innerLength);
        }
      }
      cursor = parsed.next;
    }
    const isPush = firstBulk === 'message' || firstBulk === 'pmessage';
    return {next: cursor, isPush};
  }
  return null;
}

/** Reads the command name of a client multibulk frame, or null. */
function commandNameOf(buffer, offset) {
  if (buffer.toString('latin1', offset, offset + 1) !== '*') {
    return null;
  }
  const parsed = parseFrame(buffer, offset);
  if (parsed === null) {
    return null;
  }
  // First element: a bulk string.
  const lineEnd = buffer.indexOf('\r\n', offset + 4);
  if (lineEnd === -1) {
    return null;
  }
  return buffer.toString('utf8', offset + 4, lineEnd).toUpperCase();
}

// ---------------------------------------------------------------------------
// The proxy.
// ---------------------------------------------------------------------------

const connections = new Set();

net.createServer((client) => {
  const upstream = net.connect({host: UPSTREAM_HOST, port: UPSTREAM_PORT});
  connections.add(client);
  let clientBuffer = Buffer.alloc(0);
  let serverBuffer = Buffer.alloc(0);

  const pumpClient = () => {
    for (;;) {
      const name = commandNameOf(clientBuffer, 0);
      const parsed = parseFrame(clientBuffer, 0);
      if (parsed === null) {
        return; // incomplete frame: wait for more bytes
      }
      const frame = clientBuffer.subarray(0, parsed.next);
      clientBuffer = clientBuffer.subarray(parsed.next);
      if (blackhole && name === 'PUBLISH') {
        // Swallowed delivery: the publisher believes it succeeded (0
        // receivers), but the message never reaches the server.
        client.write(':0\r\n');
        continue;
      }
      upstream.write(frame);
    }
  };

  const pumpServer = () => {
    for (;;) {
      const parsed = parseFrame(serverBuffer, 0);
      if (parsed === null) {
        return;
      }
      const frame = serverBuffer.subarray(0, parsed.next);
      serverBuffer = serverBuffer.subarray(parsed.next);
      if (blackhole && parsed.isPush) {
        // Dropped delivery: subscribers never see the message.
        continue;
      }
      client.write(frame);
    }
  };

  client.on('data', (chunk) => {
    clientBuffer = Buffer.concat([clientBuffer, chunk]);
    pumpClient();
  });
  upstream.on('data', (chunk) => {
    serverBuffer = Buffer.concat([serverBuffer, chunk]);
    pumpServer();
  });
  const drop = () => {
    connections.delete(client);
    upstream.destroy();
    client.destroy();
  };
  client.on('error', drop);
  upstream.on('error', drop);
  client.on('close', drop);
  upstream.on('close', drop);
}).listen(LISTEN_PORT, () => {
  console.log(`blackhole-proxy: listening on ${LISTEN_PORT}, upstream ${UPSTREAM_HOST}:${UPSTREAM_PORT}`);
});

http
  .createServer((request, response) => {
    if (request.url === '/blackhole/on') {
      blackhole = true;
      console.log('blackhole-proxy: DELIVERY BLACKHOLE ON (ping still flows)');
      response.end(JSON.stringify({blackhole}));
      return;
    }
    if (request.url === '/blackhole/off') {
      blackhole = false;
      console.log('blackhole-proxy: delivery restored');
      response.end(JSON.stringify({blackhole}));
      return;
    }
    if (request.url === '/status') {
      response.end(JSON.stringify({blackhole}));
      return;
    }
    response.statusCode = 404;
    response.end('usage: GET /blackhole/on | /blackhole/off | /status');
  })
  .listen(CONTROL_PORT, () => {
    console.log(`blackhole-proxy: control on ${CONTROL_PORT}`);
  });
