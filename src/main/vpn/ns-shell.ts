// Terminals inside a VPN's network namespace. The SOCKS relay that runs in there (as the
// user) also starts shells, on request over a Unix socket in the tunnel's work dir: Unix
// sockets work across network namespaces, the dir is the user's alone, and nothing listens
// on the network. The app's side (NsShell) looks like a LocalShell to the terminal code.
//
// Protocol, one JSON object per line. App: {open: {cols, rows, shell, cwd, env}} first, then
// {d: text} and {resize: [cols, rows]}. Relay: {d: text}, and {exit: reason} at the end.
import { chmodSync, rmSync } from 'node:fs';
import net from 'node:net';
import { basename } from 'node:path';
import type * as Pty from 'node-pty';
import type { LocalShellEvents } from '../local-shell';

interface OpenRequest {
  cols: number;
  rows: number;
  shell: string;
  cwd: string;
  env: Record<string, string>;
}

/** Calls fn with each JSON line that arrives on sock. */
function onLines(sock: net.Socket, fn: (msg: Record<string, unknown>) => void): void {
  let buffer = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      try {
        fn(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Not ours: ignore.
      }
    }
  });
}

const send = (sock: net.Socket, msg: unknown): void => {
  if (!sock.destroyed) sock.write(`${JSON.stringify(msg)}\n`);
};

/** Runs inside the namespace: starts a shell in a pseudo-terminal for each connection. */
export function serveShells(path: string, pty: typeof Pty): Promise<net.Server> {
  rmSync(path, { force: true });
  const server = net.createServer((sock) => {
    let proc: Pty.IPty | undefined;
    onLines(sock, (msg) => {
      if (!proc && msg.open) {
        const o = msg.open as OpenRequest;
        try {
          proc = pty.spawn(o.shell, [], {
            name: 'xterm-256color',
            cols: o.cols,
            rows: o.rows,
            cwd: o.cwd,
            env: o.env,
          });
        } catch (err) {
          send(sock, { exit: `Could not start ${o.shell}: ${(err as Error).message}` });
          sock.end();
          return;
        }
        proc.onData((d) => send(sock, { d }));
        proc.onExit(({ exitCode, signal }) => {
          proc = undefined;
          const name = basename(o.shell);
          send(sock, {
            exit: signal
              ? `${name} was stopped (signal ${signal})`
              : `${name} exited (code ${exitCode})`,
          });
          sock.end();
        });
      } else if (proc && typeof msg.d === 'string') {
        proc.write(msg.d);
      } else if (proc && Array.isArray(msg.resize)) {
        const [cols, rows] = msg.resize as number[];
        if (cols > 0 && rows > 0) proc.resize(cols, rows);
      }
    });
    sock.on('close', () => proc?.kill('SIGHUP'));
    sock.on('error', () => sock.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      chmodSync(path, 0o600);
      resolve(server);
    });
  });
}

/** The app's end of a terminal inside a VPN. */
export class NsShell {
  private closed = false;

  private constructor(private readonly sock: net.Socket) {}

  static open(
    socketPath: string,
    request: OpenRequest,
    vpnName: string,
    events: LocalShellEvents,
  ): NsShell {
    const sock = net.connect(socketPath);
    const conn = new NsShell(sock);
    let reason = `The VPN ${vpnName} closed`;
    // First, before anything typed: the socket keeps writes in order until it connects.
    send(sock, { open: request });
    onLines(sock, (msg) => {
      if (typeof msg.d === 'string') events.data(msg.d);
      else if (typeof msg.exit === 'string') reason = msg.exit;
    });
    sock.on('error', (err) => {
      reason = `Could not open a terminal in ${vpnName}: ${err.message}`;
    });
    sock.on('close', () => {
      if (conn.closed) return;
      conn.closed = true;
      events.close(reason);
    });
    return conn;
  }

  write(data: string): void {
    if (!this.closed) send(this.sock, { d: data });
  }

  resize(cols: number, rows: number): void {
    if (!this.closed && cols > 0 && rows > 0) send(this.sock, { resize: [cols, rows] });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sock.destroy();
  }
}
