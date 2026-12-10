import net from 'node:net';
import type { AddressInfo } from 'node:net';

export function listen(server: net.Server, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, host, () => resolve((server.address() as AddressInfo).port)),
  );
}

export function echoServer(): net.Server {
  return net.createServer((s) => s.pipe(s));
}

export function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
