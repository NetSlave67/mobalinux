// WireGuard runs in the kernel, inside a rootless network namespace (see netns.ts): an
// unprivileged user namespace may create its own wg0. Its UDP socket lives in that namespace
// too, so the tunnel leaves through slirp4netns like any other app's traffic, and the host's
// own interfaces, routes and WireGuard are never touched. Terminals inside work as for OpenVPN.
//
// Where that isn't possible (no wg tool, a kernel without WireGuard), it falls back to
// wireproxy: userspace, SOCKS only, no terminal.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VpnProfile } from '../../shared/types';
import { missingError } from '../packages';
import type { Launcher, Tunnel } from './manager';
import { GUEST_IP, GUEST_SOCKS_PORT, SLIRP_DNS, startNamespace } from './netns';
import { runUntilReady, which } from './process';

export function wireproxyConfig(wgConfigPath: string, port: number): string {
  return `WGConfig = ${wgConfigPath}\n\n[Socks5]\nBindAddress = 127.0.0.1:${port}\n`;
}

export interface WgConfig {
  /** The config without wg-quick's keys, for `wg setconf`. */
  wg: string;
  addresses: string[];
  dns: string[];
  search: string[];
  mtu?: number;
  /** Every peer's AllowedIPs: what goes through the tunnel. */
  allowedIps: string[];
}

/** wg-quick keys that `wg setconf` rejects. Scripts (PostUp...) are never run. */
const QUICK_KEYS = new Set([
  'address',
  'dns',
  'mtu',
  'table',
  'preup',
  'postup',
  'predown',
  'postdown',
  'saveconfig',
]);

export function parseWgConfig(text: string): WgConfig {
  const out: WgConfig = { wg: '', addresses: [], dns: [], search: [], allowedIps: [] };
  const lines: string[] = [];
  let section = '';
  const list = (v: string): string[] =>
    v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    if (/^\[.*\]$/.test(line)) {
      section = line.slice(1, -1).trim().toLowerCase();
      lines.push(line);
      continue;
    }
    const eq = line.indexOf('=');
    const key = (eq < 0 ? line : line.slice(0, eq)).trim().toLowerCase();
    const value = eq < 0 ? '' : line.slice(eq + 1).trim();
    if (section === 'interface' && QUICK_KEYS.has(key)) {
      if (key === 'address') out.addresses.push(...list(value));
      if (key === 'mtu') out.mtu = Number(value) || undefined;
      if (key === 'dns') {
        for (const d of list(value)) (isIP(d) ? out.dns : out.search).push(d);
      }
      continue;
    }
    if (section === 'peer' && key === 'allowedips') out.allowedIps.push(...list(value));
    lines.push(line);
  }
  out.wg = lines.join('\n') + '\n';
  return out;
}

/**
 * Runs as root inside the namespace. Args: dir node socks pty mtu addresses routes (the last
 * two space-separated). Like wg-quick, the tunnel's own packets (fwmark) skip its routes.
 */
export const WG_SCRIPT = `set -eu
dir=$1 node=$2 socks=$3 pty=$4 mtu=$5 addrs=$6 routes=$7
fail() { echo "ERROR $*"; exit 1; }
v6() { case $1 in *:*) return 0;; *) return 1;; esac; }
while [ ! -e "$dir/net-ready" ]; do sleep 0.1; done
mount --bind "$dir/resolv.conf" /etc/resolv.conf
# ping in terminals inside the VPN.
echo "0 2147483647" > /proc/sys/net/ipv4/ping_group_range 2>/dev/null || true
ip link add wg0 type wireguard 2>"$dir/err" || fail "This kernel has no WireGuard: $(cat "$dir/err")"
# Endpoint names are looked up now, through slirp4netns's DNS. Through a pipe: Ubuntu's
# AppArmor profile lets wg open files under /etc/wireguard only.
cat "$dir/wg.conf" | wg setconf wg0 /dev/stdin 2>"$dir/err" || fail "$(cat "$dir/err")"
rm -f "$dir/wg.conf"
wg set wg0 fwmark 51820
for a in $addrs; do
  ip address add "$a" dev wg0 2>"$dir/err" || v6 "$a" || fail "Could not add the address $a: $(cat "$dir/err")"
done
ip link set wg0 mtu "$mtu" up
for r in $routes; do
  if v6 "$r"; then ip -6 route replace "$r" dev wg0 table 51820 2>/dev/null || true
  else ip route replace "$r" dev wg0 table 51820 2>"$dir/err" || fail "Could not add the route $r: $(cat "$dir/err")"; fi
done
for f in -4 -6; do
  ip $f rule add not fwmark 51820 table 51820 2>/dev/null || true
  ip $f rule add table main suppress_prefixlength 0 2>/dev/null || true
done
[ -e "$dir/resolv.wg" ] && cat "$dir/resolv.wg" > "$dir/resolv.conf"
ELECTRON_RUN_AS_NODE=1 exec "$node" "$socks" ${GUEST_IP} ${GUEST_SOCKS_PORT} "$dir/shell.sock" "$pty"
`;

export interface WireguardOptions {
  /** Executable that runs the SOCKS script with ELECTRON_RUN_AS_NODE=1 (Electron or node). */
  nodePath: string;
  socksScript: string;
  binDirs?: string[];
  /** node-pty's directory: terminals inside the VPN. */
  ptyDir?: string;
  /** Tests only: let the namespace reach the host's 127.0.0.1. */
  hostLoopback?: boolean;
  /** Tests only: stands in for kernelWireguard. */
  kernel?: () => Promise<boolean>;
}

/** Whether an unprivileged namespace may create a WireGuard interface here. */
export function kernelWireguard(): Promise<boolean> {
  return new Promise((resolve) =>
    execFile(
      'unshare',
      ['--user', '--map-root-user', '--net', 'ip', 'link', 'add', 'wg0', 'type', 'wireguard'],
      { timeout: 5000 },
      (err) => resolve(!err),
    ),
  );
}

/** Why WireGuard can't run in the kernel here (`what` needs it), or undefined if it can. */
async function noKernel(
  binDirs?: string[],
  kernel = kernelWireguard,
): Promise<((what: string) => Error) | undefined> {
  const missing = ['unshare', 'ip', 'slirp4netns', 'wg'].filter((t) => !which(t, binDirs));
  if (missing.length)
    return (what) => missingError('wireguard', `${what} needs ${missing.join(', ')}.`);
  if (!(await kernel()))
    return (what) =>
      new Error(
        `${what} needs WireGuard in the kernel (Linux 5.6 or later; if it is a module: sudo modprobe wireguard).`,
      );
  return undefined;
}

export function createWireguardLauncher(opts: WireguardOptions): Launcher {
  return async (profile: VpnProfile, port: number): Promise<Tunnel> => {
    let text: string;
    try {
      text = readFileSync(profile.configPath, 'utf8');
    } catch (err) {
      throw new Error(`Could not read ${profile.configPath}: ${(err as Error).message}`, {
        cause: err,
      });
    }
    const reason = await noKernel(opts.binDirs, opts.kernel);
    if (reason) {
      const bin = which('wireproxy', opts.binDirs);
      if (!bin) throw reason('WireGuard');
      return wireproxy(bin, profile, port, reason(`A terminal inside ${profile.name}`).message);
    }

    const conf = parseWgConfig(text);
    const dir = mkdtempSync(join(tmpdir(), 'mobalinux-wg-'));
    writeFileSync(join(dir, 'resolv.conf'), `nameserver ${SLIRP_DNS}\n`);
    if (conf.dns.length) {
      const resolv = conf.dns.map((d) => `nameserver ${d}`);
      if (conf.search.length) resolv.push(`search ${conf.search.join(' ')}`);
      writeFileSync(join(dir, 'resolv.wg'), resolv.join('\n') + '\n');
    }
    writeFileSync(join(dir, 'wg.conf'), conf.wg, { mode: 0o600 });
    const routes = profile.routes?.length ? profile.routes : conf.allowedIps;
    return startNamespace({
      dir,
      command: [
        'sh',
        '-c',
        WG_SCRIPT,
        'sh',
        dir,
        opts.nodePath,
        opts.socksScript,
        opts.ptyDir ?? '',
        String(conf.mtu ?? 1420),
        conf.addresses.join(' '),
        routes.join(' '),
      ],
      port,
      name: 'WireGuard',
      binDirs: opts.binDirs,
      timeoutMs: 30_000,
      hostLoopback: opts.hostLoopback,
      shells: !!opts.ptyDir,
    });
  };
}

/** The userspace fallback: SOCKS only. `reason` says why there is no terminal. */
async function wireproxy(
  bin: string,
  profile: VpnProfile,
  port: number,
  reason: string,
): Promise<Tunnel> {
  const dir = mkdtempSync(join(tmpdir(), 'mobalinux-wg-'));
  const conf = join(dir, 'wireproxy.conf');
  writeFileSync(conf, wireproxyConfig(profile.configPath, port), { mode: 0o600 });

  const proc = runUntilReady(bin, ['-c', conf], port);
  const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
  try {
    await proc.ready;
  } catch (err) {
    cleanup();
    throw err;
  }
  return {
    onExit: (cb) =>
      proc.child.once('exit', (code) =>
        cb(code ? new Error(`wireproxy exited (${code})`) : undefined),
      ),
    stop: async () => {
      await proc.stop();
      cleanup();
    },
    shellError: reason,
  };
}
