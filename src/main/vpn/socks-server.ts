// Minimal SOCKS5 server (no auth, CONNECT only). It runs inside the VPN network
// namespace, so every connection and DNS lookup it makes goes through the tunnel.
import net from 'node:net';
import type * as Pty from 'node-pty';
import { serveShells } from './ns-shell';

const VERSION = 5;
const REPLY = { ok: 0, fail: 1, notAllowed: 2, refused: 5, cmdUnsupported: 7, addrUnsupported: 8 };

function reply(socket: net.Socket, code: number): void {
  socket.end(Buffer.from([VERSION, code, 0, 1, 0, 0, 0, 0, 0, 0]));
}

function parseTarget(buf: Buffer): { host: string; port: number; size: number } | null {
  if (buf.length < 5) return null;
  const type = buf[3];
  let host: string;
  let offset: number;
  if (type === 1) {
    if (buf.length < 10) return null;
    host = Array.from(buf.subarray(4, 8)).join('.');
    offset = 8;
  } else if (type === 3) {
    const len = buf[4];
    if (buf.length < 5 + len + 2) return null;
    host = buf.subarray(5, 5 + len).toString('utf8');
    offset = 5 + len;
  } else if (type === 4) {
    if (buf.length < 22) return null;
    const parts = [];
    for (let i = 4; i < 20; i += 2) parts.push(buf.readUInt16BE(i).toString(16));
    host = parts.join(':');
    offset = 20;
  } else {
    throw new Error('address type');
  }
  return { host, port: buf.readUInt16BE(offset), size: offset + 2 };
}

function handle(client: net.Socket): void {
  let buf = Buffer.alloc(0);
  let stage: 'greeting' | 'request' = 'greeting';

  const onData = (chunk: Buffer): void => {
    buf = Buffer.concat([buf, chunk]);
    if (stage === 'greeting') {
      if (buf.length < 2 || buf.length < 2 + buf[1]) return;
      if (buf[0] !== VERSION) return void client.destroy();
      const methods = buf.subarray(2, 2 + buf[1]);
      if (!methods.includes(0)) return void client.end(Buffer.from([VERSION, 0xff]));
      client.write(Buffer.from([VERSION, 0]));
      buf = buf.subarray(2 + buf[1]);
      stage = 'request';
    }
    if (buf.length < 4) return;
    if (buf[1] !== 1) return reply(client, REPLY.cmdUnsupported);
    let target;
    try {
      target = parseTarget(buf);
    } catch {
      return reply(client, REPLY.addrUnsupported);
    }
    if (!target) return;
    client.off('data', onData);
    const rest = buf.subarray(target.size);
    let connected = false;
    const upstream = net.connect(target.port, target.host, () => {
      connected = true;
      client.write(Buffer.from([VERSION, REPLY.ok, 0, 1, 0, 0, 0, 0, 0, 0]));
      if (rest.length) upstream.write(rest);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (!connected) {
        reply(client, err.code === 'ECONNREFUSED' ? REPLY.refused : REPLY.fail);
      } else client.destroy();
    });
    client.on('close', () => upstream.destroy());
  };

  client.on('data', onData);
  client.on('error', () => client.destroy());
}

export function createSocksServer(): net.Server {
  return net.createServer(handle);
}

/**
 * Args: host port [shell-socket node-pty-dir]. With the last two it also starts terminals
 * inside the namespace (see ns-shell). READY once everything listens.
 */
if (typeof require !== 'undefined' && require.main === module) {
  const [host = '0.0.0.0', port = '1080', shellSocket, ptyDir] = process.argv.slice(2);
  // A terminal problem (say node-pty can't load) must not take the tunnel down.
  const shells = async (): Promise<void> => {
    if (!shellSocket || !ptyDir) return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- a path known only at run time
      await serveShells(shellSocket, require(ptyDir) as typeof Pty);
    } catch (err) {
      process.stderr.write(`Terminals unavailable: ${(err as Error).message}\n`);
    }
  };
  void Promise.all([
    new Promise<void>((resolve) => createSocksServer().listen(Number(port), host, resolve)),
    shells(),
  ]).then(() => process.stdout.write('READY\n'));
}
