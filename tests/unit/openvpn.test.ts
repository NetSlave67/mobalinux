import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  INNER_SCRIPT,
  createOpenvpnLauncher,
  dnsUpScript,
  routeArgs,
  unshareArgs,
} from '../../src/main/vpn/openvpn';
import { GUEST_IP, GUEST_SOCKS_PORT, hostfwdRequest } from '../../src/main/vpn/netns';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'moba-ovpn-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('unshareArgs', () => {
  it('creates user, net, mount and pid namespaces that die with the app', () => {
    const args = unshareArgs('/d', '/c.ovpn', '/node', '/socks.cjs');
    for (const flag of [
      '--user',
      '--map-root-user',
      '--net',
      '--mount',
      '--pid',
      '--fork',
      '--kill-child',
    ]) {
      expect(args).toContain(flag);
    }
    expect(args.slice(-5)).toEqual(['/d', '/c.ovpn', '/node', '/socks.cjs', '']);
  });

  it('passes node-pty and extra openvpn options after the paths', () => {
    const args = unshareArgs('/d', '/c.ovpn', '/n', '/s', '/pty', ['--route', '10.0.0.0']);
    expect(args.slice(-7)).toEqual(['/d', '/c.ovpn', '/n', '/s', '/pty', '--route', '10.0.0.0']);
    expect(INNER_SCRIPT).toContain('--daemon "$@"');
    // The relay listens on slirp's side, not on the VPN's.
    expect(INNER_SCRIPT).toContain(`"$socks" ${GUEST_IP} ${GUEST_SOCKS_PORT} "$dir/shell.sock"`);
  });

  it('passes paths as positional args, never interpolated into the script', () => {
    const args = unshareArgs('/d', '/evil $(rm -rf ~).ovpn', '/n', '/s');
    expect(args[args.indexOf('-c') + 1]).toBe(INNER_SCRIPT);
    expect(INNER_SCRIPT).not.toContain('evil');
  });

  it('is valid POSIX shell', () => {
    execFileSync('sh', ['-n', '-c', INNER_SCRIPT]);
  });
});

describe('routeArgs', () => {
  it('turns networks into --route options and ignores the server default route', () => {
    expect(routeArgs()).toEqual([]);
    expect(routeArgs(['10.0.0.0/8', '192.168.50.0/24', '203.0.113.7', '0.0.0.0/0'])).toEqual([
      '--pull-filter',
      'ignore',
      'redirect-gateway',
      ...['--route', '10.0.0.0', '255.0.0.0'],
      ...['--route', '192.168.50.0', '255.255.255.0'],
      ...['--route', '203.0.113.7', '255.255.255.255'],
      ...['--route', '0.0.0.0', '0.0.0.0'],
    ]);
  });
});

describe('hostfwdRequest', () => {
  it('forwards only from host loopback to the in-namespace SOCKS server', () => {
    expect(JSON.parse(hostfwdRequest(5555))).toEqual({
      execute: 'add_hostfwd',
      arguments: {
        proto: 'tcp',
        host_addr: '127.0.0.1',
        host_port: 5555,
        guest_addr: GUEST_IP,
        guest_port: GUEST_SOCKS_PORT,
      },
    });
  });
});

describe('dnsUpScript', () => {
  const run = (env: Record<string, string>) => {
    const resolv = join(dir, 'resolv.conf');
    writeFileSync(resolv, 'nameserver 10.0.2.3\n');
    const script = join(dir, 'up.sh');
    writeFileSync(script, dnsUpScript(resolv), { mode: 0o700 });
    execFileSync(script, ['tun0', '1500'], { env: { PATH: process.env.PATH, ...env } });
    return readFileSync(resolv, 'utf8');
  };

  it('writes DNS servers pushed by the VPN', () => {
    const out = run({
      foreign_option_1: 'dhcp-option DNS 10.8.0.1',
      foreign_option_2: 'dhcp-option DOMAIN corp.lan',
      foreign_option_3: 'dhcp-option DNS 10.8.0.2',
    });
    expect(out.trim().split('\n').sort()).toEqual(['nameserver 10.8.0.1', 'nameserver 10.8.0.2']);
  });

  it('keeps the default resolver when no DNS is pushed', () => {
    expect(run({ foreign_option_1: 'dhcp-option DOMAIN corp.lan' })).toBe('nameserver 10.0.2.3\n');
  });
});

describe('OpenVPN launcher', () => {
  it('explains which tool is missing', async () => {
    const path = process.env.PATH;
    process.env.PATH = '/nonexistent';
    try {
      const launch = createOpenvpnLauncher({ nodePath: '/n', socksScript: '/s' });
      await expect(
        launch({ id: 'v', name: 'o', kind: 'openvpn', configPath: '/c.ovpn' }, 1),
      ).rejects.toThrow(/OpenVPN needs unshare/);
    } finally {
      process.env.PATH = path;
    }
  });
});
