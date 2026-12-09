import net from 'node:net';

function listenOnFreePort(host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => resolve(server));
  });
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

/** Allocates `count` distinct free TCP ports on the loopback interface. */
export async function allocateFreePorts(count, host = '127.0.0.1') {
  const servers = await Promise.all(
    Array.from({length: count}, () => listenOnFreePort(host)),
  );
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map(closeServer));
  if (new Set(ports).size !== ports.length) {
    throw new Error(`Free-port allocation returned duplicates: ${ports.join(', ')}`);
  }
  return ports;
}
