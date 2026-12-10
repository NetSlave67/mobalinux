import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
}

export interface SshShell {
  client: Client;
  stream: ClientChannel;
}

/** Turns ssh2 errors into something a person can act on. */
export function describeError(err: Error & { level?: string; code?: string }): string {
  if (/keepalive timeout/i.test(err.message)) {
    return 'The server stopped answering keepalives (network dropped or server hung)';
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
    keepaliveInterval: 15_000,
    keepaliveCountMax: 4,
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
  if (opts.proxyPort) config.sock = await socksSocket(opts.proxyPort, host, port);

  return new Promise((resolve, reject) => {
    const client = new Client();
    const onError = (err: Error) => reject(hostKeyError ?? err);
    client.once('error', onError);
    client.once('ready', () => {
      client.off('error', onError);
      // Errors after login are reported through 'close'; an unhandled one would crash main.
      client.on('error', () => undefined);
      resolve(client);
    });
    client.connect(config);
  });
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
