import { createHash } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import net, { type Socket } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import { SocksClient } from 'socks';
import type { Session } from '../shared/types';

export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? homedir() + p.slice(1) : p;
}

/** Connect to host:port through a local SOCKS5 port (the session's VPN). */
export async function socksSocket(proxyPort: number, host: string, port: number) {
  const { socket } = await SocksClient.createConnection({
    proxy: { host: '127.0.0.1', port: proxyPort, type: 5 },
    command: 'connect',
    destination: { host, port },
    timeout: 15_000,
  });
  return socket;
}

export interface SshOptions {
  password?: string;
  proxyPort?: number;
  /** Fingerprint stored from an earlier connection, if any. */
  knownFingerprint?: string;
  /** Called on first contact so the caller can remember the key (trust on first use). */
  onNewHostKey: (fingerprint: string) => void;
  keepalive?: Partial<KeepaliveOptions>;
}

export interface KeepaliveOptions {
  /** How often to ping the server (also keeps NAT and firewall state alive). */
  every: number;
  /** Silence after which a server that answers pings counts as stalled (shown to the user). */
  stallAfter: number;
  /** Silence after which a server that answers pings counts as gone. */
  deadAfter: number;
}

// ssh2's own keepalive hangs up after a few unanswered pings, even while the server is
// still sending data, and some devices (MikroTik, older dropbear) never answer them at
// all, so idle sessions dropped after a minute. Here any data from the server counts as
// an answer, a slow link gets minutes rather than seconds, and a server that never
// answers pings is left to TCP keepalive, which notices a dead peer at the network level.
export const KEEPALIVE: KeepaliveOptions = {
  every: 15_000,
  stallAfter: 30_000,
  deadAfter: 300_000,
};

export interface SshShell {
  client: Client;
  stream: ClientChannel;
}

/** Turns ssh2 errors into something a person can act on. */
export function describeError(err: Error & { level?: string; code?: string }): string {
  if (/keepalive timeout/i.test(err.message)) {
    return 'No reply from the server for several minutes (network dropped or server hung)';
  }
  if (err.code === 'ECONNRESET') return 'Connection reset by the server or a firewall';
  if (err.code === 'ETIMEDOUT' || err.level === 'client-timeout') return 'Connection timed out';
  if (err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH') return 'Host unreachable';
  return err.message;
}

/** Opens an authenticated SSH connection (no channels yet). */
export async function connect(session: Session, opts: SshOptions): Promise<Client> {
  const host = session.host!;
  const port = session.port ?? 22;
  let hostKeyError: Error | undefined;

  const config: ConnectConfig = {
    host,
    port,
    username: session.username || userInfo().username,
    readyTimeout: 20_000,
    // Off: see KEEPALIVE.
    keepaliveInterval: 0,
    hostVerifier: (key: Buffer) => {
      const fp = fingerprint(key);
      if (!opts.knownFingerprint) {
        opts.onNewHostKey(fp);
        return true;
      }
      if (opts.knownFingerprint === fp) return true;
      hostKeyError = new Error(
        `Host key for ${host}:${port} changed (now ${fp}). Refusing to connect.`,
      );
      return false;
    },
  };
  if (opts.password) config.password = opts.password;
  if (session.keyPath) config.privateKey = readFileSync(expandHome(session.keyPath));
  if (process.env.SSH_AUTH_SOCK) config.agent = process.env.SSH_AUTH_SOCK;
  const sock = opts.proxyPort
    ? await socksSocket(opts.proxyPort, host, port)
    : await tcpSocket(host, port);
  config.sock = sock;

  return new Promise((resolve, reject) => {
    const client = new Client();
    const onError = (err: Error) => reject(hostKeyError ?? err);
    client.once('error', onError);
    client.once('ready', () => {
      client.off('error', onError);
      // Errors after login are reported through 'close'; an unhandled one would crash main.
      client.on('error', () => undefined);
      keepAlive(client, sock, { ...KEEPALIVE, ...opts.keepalive });
      resolve(client);
    });
    client.connect(config);
  });
}

function tcpSocket(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const fail = (err: Error): void => (clearTimeout(timer), sock.destroy(), reject(err));
    const timer = setTimeout(
      () => fail(Object.assign(new Error('Connection timed out'), { code: 'ETIMEDOUT' })),
      20_000,
    );
    sock.once('error', fail);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.off('error', fail);
      resolve(sock);
    });
  });
}

const STALL = 'moba:stall';

/** Reports a connection going quiet (true) and coming back (false). */
export function onStall(client: Client, fn: (stalled: boolean) => void): void {
  (client as EventEmitter).on(STALL, fn);
}

/** ssh2 internals used to send pings and hear their replies (checked by a unit test). */
interface ClientInternals {
  _protocol?: { ping(): void };
  _callbacks?: ((failed: boolean) => void)[];
}

function keepAlive(client: Client, sock: Socket, o: KeepaliveOptions): void {
  sock.setNoDelay(true);
  // Lets the kernel find a dead peer even when the server ignores our pings.
  sock.setKeepAlive(true, o.every);
  const internals = client as unknown as ClientInternals;
  let heard = Date.now();
  let answersPings = false;
  let stalled = false;
  const setStalled = (value: boolean): void => {
    if (value === stalled) return;
    stalled = value;
    (client as EventEmitter).emit(STALL, value);
  };
  sock.on('data', () => {
    heard = Date.now();
    setStalled(false);
  });
  const timer = setInterval(() => {
    const quiet = Date.now() - heard;
    if (answersPings && quiet >= o.deadAfter) {
      clearInterval(timer);
      client.emit(
        'error',
        Object.assign(new Error('Keepalive timeout'), { level: 'client-timeout' }),
      );
      sock.destroy();
      return;
    }
    setStalled(answersPings && quiet >= o.stallAfter);
    if (!sock.writable || !internals._protocol || !internals._callbacks) return;
    // A reply, success or failure, proves the server is there. Replies come back in order.
    internals._callbacks.push(() => (answersPings = true));
    internals._protocol.ping();
  }, o.every);
  sock.once('close', () => clearInterval(timer));
}

export async function openShell(
  session: Session,
  opts: SshOptions,
  size: { cols: number; rows: number },
): Promise<SshShell> {
  const client = await connect(session, opts);
  return new Promise((resolve, reject) => {
    client.shell({ term: 'xterm-256color', ...size }, (err, stream) => {
      if (err) {
        client.end();
        reject(err);
      } else resolve({ client, stream });
    });
  });
}
