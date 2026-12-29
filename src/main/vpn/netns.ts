// A rootless network namespace (unshare + slirp4netns) for tunnels that need a real
// interface: OpenVPN's tun, WireGuard's wg0. The host's routing table never changes; the only
// ways in are a SOCKS5 port forwarded to 127.0.0.1 on the host and the terminal socket.
import { spawn } from 'node:child_process';
import { existsSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import type { Tunnel } from './manager';
import { runUntilReady, which } from './process';

export const GUEST_IP = '10.0.2.100';
export const GUEST_SOCKS_PORT = 1080;
export const SLIRP_DNS = '10.0.2.3';

/** unshare options: user, net, mount and pid namespaces that die with the app. */
export const UNSHARE_FLAGS = [
  '--user',
  '--map-root-user',
  '--net',
  '--mount',
  '--pid',
  '--fork',
  '--kill-child',
];

export function hostfwdRequest(hostPort: number): string {
  return JSON.stringify({
    execute: 'add_hostfwd',
    arguments: {
      proto: 'tcp',
      host_addr: '127.0.0.1',
      host_port: hostPort,
      guest_addr: GUEST_IP,
      guest_port: GUEST_SOCKS_PORT,
    },
  });
}

export function slirpCall(apiSocket: string, request: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(apiSocket, () => sock.end(request));
    let out = '';
    sock.on('data', (d) => (out += d));
    sock.on('error', reject);
    sock.on('close', () => {
      try {
        const res = JSON.parse(out);
        if (res.error)
          reject(new Error(`slirp4netns: ${res.error.desc ?? JSON.stringify(res.error)}`));
        else resolve();
      } catch {
        reject(new Error(`slirp4netns: unexpected reply ${out}`));
      }
    });
  });
}

async function waitFor(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export interface NamespaceOptions {
  /** Work dir (removed on stop). The script waits for `$dir/net-ready`, then prints READY. */
  dir: string;
  /** `unshare` arguments after the namespace flags: the command to run inside. */
  command: string[];
  /** Host port forwarded to the SOCKS relay inside. */
  port: number;
  /** Name in errors, e.g. "OpenVPN". */
  name: string;
  binDirs?: string[];
  timeoutMs?: number;
  /** Let the namespace reach the host's 127.0.0.1 (tests only). */
  hostLoopback?: boolean;
  /** Terminals inside: the relay serves them on `$dir/shell.sock`. */
  shells?: boolean;
}

export async function startNamespace(o: NamespaceOptions): Promise<Tunnel> {
  const ns = runUntilReady('unshare', [...UNSHARE_FLAGS, ...o.command], /^READY$/m, {
    timeoutMs: o.timeoutMs ?? 90_000,
  });
  const pid = ns.child.pid;
  let slirp: ReturnType<typeof spawn> | undefined;
  const cleanup = async (): Promise<void> => {
    // unshare --fork ignores SIGTERM; killing it takes the whole namespace with it.
    if (ns.child.exitCode === null && ns.child.signalCode === null) {
      const exited = new Promise((r) => ns.child.once('exit', r));
      ns.child.kill('SIGKILL');
      await exited;
    }
    slirp?.kill('SIGTERM');
    rmSync(o.dir, { recursive: true, force: true });
  };

  try {
    if (!pid) throw new Error('Could not start network namespace');
    const ownNet = readlinkSync('/proc/self/ns/net');
    await waitFor(() => {
      try {
        return readlinkSync(`/proc/${pid}/ns/net`) !== ownNet;
      } catch {
        return false;
      }
    }, 'network namespace');

    const api = join(o.dir, 'slirp.sock');
    slirp = spawn(
      which('slirp4netns', o.binDirs)!,
      [
        '--configure',
        '--mtu=65520',
        ...(o.hostLoopback ? [] : ['--disable-host-loopback']),
        '--api-socket',
        api,
        String(pid),
        'tap0',
      ],
      { stdio: 'ignore' },
    );
    await waitFor(() => existsSync(api), 'slirp4netns');
    await slirpCall(api, hostfwdRequest(o.port));
    writeFileSync(join(o.dir, 'net-ready'), '');
    await ns.ready;
  } catch (err) {
    await cleanup();
    throw err;
  }

  return {
    onExit: (cb) =>
      ns.child.once('exit', (code) =>
        cb(code ? new Error(`${o.name} namespace exited (${code})`) : undefined),
      ),
    stop: cleanup,
    shellSocket: o.shells ? join(o.dir, 'shell.sock') : undefined,
  };
}
