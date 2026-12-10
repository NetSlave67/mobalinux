import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWireguardLauncher, wireproxyConfig } from '../../src/main/vpn/wireguard';
import { freePort } from '../../src/main/vpn/process';

const profile = {
  id: 'v',
  name: 'wg',
  kind: 'wireguard' as const,
  configPath: '/etc/wg/site.conf',
};
let bin: string;

// Stand-in for wireproxy: listens on the configured SOCKS address and records its config path.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const conf = fs.readFileSync(process.argv[3], 'utf8');
if (process.env.FAKE_WIREPROXY_FAIL) { console.error('handshake failed'); process.exit(3); }
const [host, port] = conf.match(/BindAddress = (.+)/)[1].split(':');
require('net').createServer((s) => s.end()).listen(Number(port), host);
process.on('SIGTERM', () => process.exit(0));
`;

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'moba-bin-'));
  writeFileSync(join(bin, 'wireproxy'), FAKE);
  chmodSync(join(bin, 'wireproxy'), 0o755);
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

const canConnect = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => (s.destroy(), resolve(true)));
    s.on('error', () => resolve(false));
  });

describe('wireproxyConfig', () => {
  it('points at the WireGuard config and binds SOCKS to loopback only', () => {
    expect(wireproxyConfig('/etc/wg/site.conf', 4567)).toBe(
      'WGConfig = /etc/wg/site.conf\n\n[Socks5]\nBindAddress = 127.0.0.1:4567\n',
    );
  });
});

describe('WireGuard launcher', () => {
  it('starts wireproxy, waits for the SOCKS port, and cleans up on stop', async () => {
    const port = await freePort();
    const tunnel = await createWireguardLauncher([bin])(profile, port);
    expect(await canConnect(port)).toBe(true);
    await tunnel.stop();
    expect(await canConnect(port)).toBe(false);
  });

  it('reports an early exit with the process output', async () => {
    process.env.FAKE_WIREPROXY_FAIL = '1';
    try {
      await expect(createWireguardLauncher([bin])(profile, await freePort())).rejects.toThrow(
        /exited with code 3[\s\S]*handshake failed/,
      );
    } finally {
      delete process.env.FAKE_WIREPROXY_FAIL;
    }
  });

  it('removes its temporary config after stopping', async () => {
    const before = new Set(readdirSync(tmpdir()));
    const tunnel = await createWireguardLauncher([bin])(profile, await freePort());
    const created = readdirSync(tmpdir()).filter(
      (f: string) => f.startsWith('mobalinux-wg-') && !before.has(f),
    );
    expect(created).toHaveLength(1);
    await tunnel.stop();
    expect(existsSync(join(tmpdir(), created[0]))).toBe(false);
  });

  it('explains when wireproxy is missing', async () => {
    const path = process.env.PATH;
    process.env.PATH = '/nonexistent';
    try {
      await expect(createWireguardLauncher([])(profile, 1)).rejects.toThrow(
        /wireproxy is not installed/,
      );
    } finally {
      process.env.PATH = path;
    }
  });
});
