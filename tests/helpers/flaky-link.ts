// TCP relay between a client and a server whose server-to-client direction can be frozen,
// to act like a bad link: nothing from the server arrives until it is thawed.
import net from 'node:net';
import type { AddressInfo } from 'node:net';

export interface FlakyLink {
  port: number;
  freeze(): void;
  thaw(): void;
  close(): Promise<void>;
}

export function startFlakyLink(targetPort: number): Promise<FlakyLink> {
  const pairs = new Set<{ up: net.Socket; down: net.Socket }>();
  let frozen = false;
  const server = net.createServer((down) => {
    const up = net.connect(targetPort, '127.0.0.1');
    const pair = { up, down };
    pairs.add(pair);
    down.pipe(up);
    if (frozen) up.pause();
    else up.pipe(down);
    const end = (): void => {
      pairs.delete(pair);
      up.destroy();
      down.destroy();
    };
    up.on('error', end).on('close', end);
    down.on('error', end).on('close', end);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        freeze: () => {
          frozen = true;
          for (const { up, down } of pairs) {
            up.unpipe(down);
            up.pause();
          }
        },
        thaw: () => {
          frozen = false;
          for (const { up, down } of pairs) up.pipe(down);
        },
        close: () => {
          for (const { up, down } of pairs) {
            up.destroy();
            down.destroy();
          }
          return new Promise((r) => server.close(() => r()));
        },
      }),
    );
  });
}
