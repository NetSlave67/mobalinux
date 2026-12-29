// A real WireGuard tunnel, without root: the "site" is a second user namespace with its own
// wg0 and a TCP service, reached through slirp4netns. The app's side is the real launcher,
// relay and terminal. Skipped where user namespaces, slirp4netns, wg or kernel WireGuard are
// not available.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Tunnel } from '../../src/main/vpn/manager';
import { slirpCall } from '../../src/main/vpn/netns';
import { which } from '../../src/main/vpn/process';
import { createWireguardLauncher } from '../../src/main/vpn/wireguard';
import { buildRelay, inside, viaSocks } from './vpn-helpers';

function canRun(): boolean {
  if (!which('slirp4netns') || !which('wg') || !which('ip')) return false;
  try {
    execFileSync('unshare', ['--user', '--map-root-user', '--net', '--mount', 'true']);
    execFileSync('unshare', [
      '--user',
      '--map-root-user',
      '--net',
      'ip',
      'link',
      'add',
      'wg0',
      'type',
      'wireguard',
    ]);
    return true;
  } catch {
    return false;
  }
}

const SITE = `set -e
d=$1 peer=$2 node=$3
while [ ! -e "$d/site-ready" ]; do sleep 0.05; done
ip link add wg0 type wireguard
cat "$d/site.key" | wg set wg0 private-key /dev/stdin listen-port 51820 peer "$peer" allowed-ips 10.9.0.2/32
ip address add 10.9.0.1/24 dev wg0
ip link set wg0 up
exec "$node" -e "require('net').createServer((s) => s.end('hello from the site')).listen(9000, '10.9.0.1', () => console.log('READY'))"
`;

const ptyDir = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));

const freePort = (): Promise<number> =>
  new Promise((r) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (srv.address() as net.AddressInfo).port;
      srv.close(() => r(p));
    });
  });

describe.skipIf(!canRun())('WireGuard in a namespace (real tunnel)', () => {
  let dir: string;
  let site: ChildProcess;
  let slirp: ChildProcess;
  let sitePort: number;
  let clientKey: string;
  let sitePub: string;

  const key = (): string => execFileSync('wg', ['genkey']).toString().trim();
  const pub = (k: string): string => execFileSync('wg', ['pubkey'], { input: k }).toString().trim();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'moba-wg-run-'));
    await buildRelay(join(dir, 'socks-server.cjs'));
    const siteKey = key();
    clientKey = key();
    sitePub = pub(siteKey);
    writeFileSync(join(dir, 'site.key'), siteKey, { mode: 0o600 });

    site = spawn(
      'unshare',
      [
        '--user',
        '--map-root-user',
        '--net',
        'sh',
        '-c',
        SITE,
        'sh',
        dir,
        pub(clientKey),
        process.execPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    const ready = new Promise<void>((resolve, reject) => {
      const check = (d: Buffer): void => {
        out += d;
        if (out.includes('READY')) resolve();
      };
      site.stdout!.on('data', check);
      site.stderr!.on('data', check);
      site.once('exit', (c) => reject(new Error(`site exited ${c}: ${out}`)));
    });
    const own = readlinkSync('/proc/self/ns/net');
    while (readlinkSync(`/proc/${site.pid}/ns/net`) === own)
      await new Promise((r) => setTimeout(r, 20));
    const api = join(dir, 'site-slirp.sock');
    slirp = spawn('slirp4netns', ['--configure', '--api-socket', api, String(site.pid), 'tap0'], {
      stdio: 'ignore',
    });
    while (!existsSync(api)) await new Promise((r) => setTimeout(r, 20));
    // The site's WireGuard port, on the host's loopback.
    sitePort = await freePort();
    await slirpCall(
      api,
      JSON.stringify({
        execute: 'add_hostfwd',
        arguments: {
          proto: 'udp',
          host_addr: '127.0.0.1',
          host_port: sitePort,
          guest_addr: '10.0.2.100',
          guest_port: 51820,
        },
      }),
    );
    writeFileSync(join(dir, 'site-ready'), '');
    await ready;
  }, 30_000);

  afterAll(() => {
    site?.kill('SIGKILL');
    slirp?.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  });

  function config(privateKey = clientKey): string {
    const path = join(dir, 'office.conf');
    writeFileSync(
      path,
      `[Interface]
PrivateKey = ${privateKey}
Address = 10.9.0.2/24
DNS = 10.9.0.53, site.example
MTU = 1400
PostUp = touch ${join(dir, 'postup-ran')}

[Peer]
PublicKey = ${sitePub}
# The host's loopback, as seen from the app's namespace (allowed in tests only).
Endpoint = 10.0.2.2:${sitePort}
AllowedIPs = 10.9.0.0/24
PersistentKeepalive = 1
`,
    );
    return path;
  }

  async function up(
    routes?: string[],
    privateKey?: string,
  ): Promise<{ tunnel: Tunnel; port: number }> {
    const port = await freePort();
    const tunnel = await createWireguardLauncher({
      nodePath: process.execPath,
      socksScript: join(dir, 'socks-server.cjs'),
      ptyDir,
      hostLoopback: true,
    })(
      { id: 'v', name: 'office', kind: 'wireguard', configPath: config(privateKey), routes },
      port,
    );
    return { tunnel, port };
  }

  it('reaches the site through the tunnel, from a terminal and from SOCKS', async () => {
    const { tunnel, port } = await up();
    let stopped = false;
    try {
      expect(tunnel.shellSocket).toBeTruthy();
      const out = await inside(
        tunnel,
        'cat /etc/resolv.conf; ip route show table 51820; ip -br address show wg0; ping -c 1 -W 5 10.9.0.1',
      );
      expect(out).toContain('nameserver 10.9.0.53');
      expect(out).toContain('search site.example');
      expect(out).toMatch(/^10\.9\.0\.0\/24 dev wg0/m);
      expect(out).toMatch(/wg0 .*10\.9\.0\.2\/24/);
      expect(out).toMatch(/1 (packets )?received/);
      expect(await viaSocks(port, '10.9.0.1', 9000)).toBe('hello from the site');
      // The private key is not left on disk, and the config's scripts never run.
      expect(readdirSync(dirname(tunnel.shellSocket!))).not.toContain('wg.conf');
      expect(existsSync(join(dir, 'postup-ran'))).toBe(false);

      await tunnel.stop();
      stopped = true;
      await expect(viaSocks(port, '10.9.0.1', 9000)).rejects.toThrow();
    } finally {
      if (!stopped) await tunnel.stop();
    }
  }, 60_000);

  it('routes only the chosen networks when asked', async () => {
    const { tunnel, port } = await up(['10.9.0.1/32']);
    try {
      const out = await inside(tunnel, 'ip route show table 51820');
      expect(out).toMatch(/^10\.9\.0\.1 dev wg0/m);
      expect(out).not.toContain('10.9.0.0/24');
      expect(await viaSocks(port, '10.9.0.1', 9000)).toBe('hello from the site');
    } finally {
      await tunnel.stop();
    }
  }, 60_000);

  it("reports wg's own error for a bad config", async () => {
    await expect(up(undefined, 'not-a-key')).rejects.toThrow(
      /ERROR .*Key is not the correct length or format/,
    );
  }, 30_000);
});
