// OpenVPN needs a tun device and routes, so it runs inside a rootless network
// namespace (unshare + slirp4netns). The host's routing table never changes; the
// only way into the tunnel is a SOCKS5 port forwarded to 127.0.0.1 on the host.
import { mkdtempSync, readlinkSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VpnProfile } from '../../shared/types';
import type { Launcher, Tunnel } from './manager';
import { missingError } from '../packages';
import { runUntilReady, which } from './process';

export const GUEST_IP = '10.0.2.100';
export const GUEST_SOCKS_PORT = 1080;
const SLIRP_DNS = '10.0.2.3';

/**
 * Runs as root inside the namespace. Args: dir, config, node, socks-script, node-pty dir (for
 * terminals inside; may be empty), then extra openvpn options.
 */
export const INNER_SCRIPT = `set -eu
dir=$1 config=$2 node=$3 socks=$4 pty=$5
shift 5
while [ ! -e "$dir/net-ready" ]; do sleep 0.1; done
mount --bind "$dir/resolv.conf" /etc/resolv.conf
# ping in terminals inside the VPN.
echo "0 2147483647" > /proc/sys/net/ipv4/ping_group_range 2>/dev/null || true
cd "$(dirname "$config")"
openvpn --config "$config" --script-security 2 --up "$dir/dns-up.sh" \\
  --log "$dir/openvpn.log" --writepid "$dir/openvpn.pid" --daemon "$@"
i=0
until grep -q "Initialization Sequence Completed" "$dir/openvpn.log" 2>/dev/null; do
  i=$((i + 1))
  if [ $i -gt 900 ] || ! kill -0 "$(cat "$dir/openvpn.pid" 2>/dev/null || echo 0)" 2>/dev/null; then
    echo "openvpn failed to connect:"; tail -n 15 "$dir/openvpn.log" 2>/dev/null; exit 1
  fi
  sleep 0.1
done
ELECTRON_RUN_AS_NODE=1 exec "$node" "$socks" ${GUEST_IP} ${GUEST_SOCKS_PORT} "$dir/shell.sock" "$pty"
`;

/** OpenVPN --up hook: writes pushed DNS servers into the namespace's resolv.conf. */
export function dnsUpScript(resolvPath: string): string {
  return `#!/bin/sh
servers=$(env | sed -n 's/^foreign_option_[0-9]*=dhcp-option DNS //p')
[ -z "$servers" ] && exit 0
for s in $servers; do echo "nameserver $s"; done > '${resolvPath}'
`;
}

/** openvpn options for "only these networks": the server's default route is ignored. */
export function routeArgs(routes: string[] = []): string[] {
  if (!routes.length) return [];
  const args = ['--pull-filter', 'ignore', 'redirect-gateway'];
  for (const r of routes) {
    const [ip, bits = '32'] = r.split('/');
    const n = Number(bits);
    const mask = n ? (0xffffffff << (32 - n)) >>> 0 : 0;
    args.push('--route', ip, [24, 16, 8, 0].map((s) => (mask >>> s) & 255).join('.'));
  }
  return args;
}

export function unshareArgs(
  dir: string,
  config: string,
  node: string,
  socks: string,
  pty = '',
  extra: string[] = [],
): string[] {
  return [
    '--user',
    '--map-root-user',
    '--net',
    '--mount',
    '--pid',
    '--fork',
    '--kill-child',
    'sh',
    '-c',
    INNER_SCRIPT,
    'sh',
    dir,
    config,
    node,
    socks,
    pty,
    ...extra,
  ];
}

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

export interface OpenvpnOptions {
  /** Executable that runs the SOCKS script with ELECTRON_RUN_AS_NODE=1 (Electron or node). */
  nodePath: string;
  socksScript: string;
  binDirs?: string[];
  /** node-pty's directory: terminals inside the VPN. */
  ptyDir?: string;
}

/** What this computer lacks for OpenVPN, as an error the app can offer to fix. */
export function openvpnMissing(binDirs?: string[]): Error | undefined {
  const missing = ['unshare', 'slirp4netns', 'openvpn'].filter((t) => !which(t, binDirs));
  return missing.length
    ? missingError('openvpn', `OpenVPN needs ${missing.join(', ')}.`)
    : undefined;
}

export function createOpenvpnLauncher(opts: OpenvpnOptions): Launcher {
  return async (profile: VpnProfile, port: number): Promise<Tunnel> => {
    const missing = openvpnMissing(opts.binDirs);
    if (missing) throw missing;
    const dir = mkdtempSync(join(tmpdir(), 'mobalinux-ovpn-'));
    const resolv = join(dir, 'resolv.conf');
    writeFileSync(resolv, `nameserver ${SLIRP_DNS}\n`);
    writeFileSync(join(dir, 'dns-up.sh'), dnsUpScript(resolv), { mode: 0o700 });

    const ns = runUntilReady(
      'unshare',
      unshareArgs(
        dir,
        profile.configPath,
        opts.nodePath,
        opts.socksScript,
        opts.ptyDir,
        routeArgs(profile.routes),
      ),
      /^READY$/m,
      { timeoutMs: 90_000 },
    );
    const pid = ns.child.pid;
    let slirp: ReturnType<typeof spawn> | undefined;
    const cleanup = async (): Promise<void> => {
      await ns.stop();
      slirp?.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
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

      const api = join(dir, 'slirp.sock');
      slirp = spawn(
        which('slirp4netns', opts.binDirs)!,
        [
          '--configure',
          '--mtu=65520',
          '--disable-host-loopback',
          '--api-socket',
          api,
          String(pid),
          'tap0',
        ],
        { stdio: 'ignore' },
      );
      await waitFor(() => existsSync(api), 'slirp4netns');
      await slirpCall(api, hostfwdRequest(port));
      writeFileSync(join(dir, 'net-ready'), '');
      await ns.ready;
    } catch (err) {
      await cleanup();
      throw err;
    }

    return {
      onExit: (cb) =>
        ns.child.once('exit', (code) =>
          cb(code ? new Error(`OpenVPN namespace exited (${code})`) : undefined),
        ),
      stop: cleanup,
      shellSocket: opts.ptyDir ? join(dir, 'shell.sock') : undefined,
    };
  };
}
