// In-process SSH server for tests: accepts one password (or any auth when
// password is undefined) and echoes shell input back, prefixed by a banner.
import ssh2 from 'ssh2';
import type { AddressInfo } from 'node:net';
import { serveSftp } from './sftp-server';
import { spawn } from 'node:child_process';

const { Server, utils } = ssh2;

export interface TestSshServer {
  port: number;
  hostKey: string;
  /** Connections currently open. */
  readonly connections: number;
  /** Ends every connection from the server side (simulates a drop). */
  dropAll(): void;
  /** Ends only connections that opened SFTP. */
  dropSftp(): void;
  close(): Promise<void>;
}

/** ssh2 now and then generates an Ed25519 key its own parser rejects (~1 in 175): retry. */
function hostKey(): { private: string; public: string } {
  for (;;) {
    const key = utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(key.private) instanceof Error)) return key;
  }
}

export function startSshServer(
  opts: {
    password?: string;
    banner?: string;
    sftpRoot?: string;
    /** Commands: 'local' runs them on this machine; a function answers with fixed text. */
    exec?: 'local' | ((command: string) => string);
  } = {},
): Promise<TestSshServer> {
  const key = hostKey();
  const clients = new Set<ssh2.Connection>();
  const sftpClients = new Set<ssh2.Connection>();
  const server = new Server({ hostKeys: [key.private] }, (client) => {
    clients.add(client);
    client.on('close', () => (clients.delete(client), sftpClients.delete(client)));
    client.on('authentication', (ctx) => {
      if (opts.password === undefined) return ctx.accept();
      if (ctx.method === 'password' && ctx.password === opts.password) return ctx.accept();
      ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (ok) => ok());
        session.on('sftp', (accept, reject) => {
          if (!opts.sftpRoot) return reject();
          sftpClients.add(client);
          serveSftp(accept(), opts.sftpRoot);
        });
        session.on('window-change', (ok) => ok?.());
        session.on('exec', (accept, reject, info) => {
          if (!opts.exec) return reject();
          const stream = accept();
          if (opts.exec === 'local') {
            const child = spawn('sh', ['-c', info.command]);
            child.stdout.pipe(stream);
            child.stderr.pipe(stream.stderr);
            child.on('close', (code) => (stream.exit(code ?? 0), stream.end()));
            stream.on('close', () => child.kill());
            return;
          }
          stream.write(opts.exec(info.command));
          stream.exit(0);
          stream.end();
        });
        session.on('shell', (ok) => {
          const stream = ok();
          stream.write(opts.banner ?? 'welcome to test-host\r\n');
          stream.on('data', (d: Buffer) => {
            if (d.toString().includes('exit')) return (stream.exit(0), stream.end());
            stream.write(d);
          });
        });
      });
    });
    client.on('error', () => undefined);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        hostKey: key.public,
        get connections() {
          return clients.size;
        },
        dropAll: () => clients.forEach((c) => c.end()),
        dropSftp: () => sftpClients.forEach((c) => c.end()),
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
