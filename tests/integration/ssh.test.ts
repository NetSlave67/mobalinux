import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openShell, type SshShell } from '../../src/main/ssh';
import { createSocksServer } from '../../src/main/vpn/socks-server';
import { VpnManager } from '../../src/main/vpn/manager';
import type { Session } from '../../src/shared/types';
import { startSshServer, type TestSshServer } from '../helpers/ssh-server';
import { closeServer, listen } from '../helpers/net';

let server: TestSshServer;
let session: Session;
const size = { cols: 80, rows: 24 };

beforeAll(async () => {
  server = await startSshServer({ password: 'pw' });
  session = {
    id: 's',
    name: 'test',
    protocol: 'ssh',
    host: '127.0.0.1',
    port: server.port,
    username: 'u',
  };
  delete process.env.SSH_AUTH_SOCK;
});
afterAll(() => server.close());

function read(shell: SshShell, until: string): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    shell.stream.on('data', (d: Buffer) => {
      out += d;
      if (out.includes(until)) resolve(out);
    });
  });
}

describe('SSH against a real server', () => {
  let trusted: string | undefined;

  it('connects with a password, trusts the key on first use, and runs a shell', async () => {
    const shell = await openShell(
      session,
      { password: 'pw', onNewHostKey: (fp) => (trusted = fp) },
      size,
    );
    expect(trusted).toMatch(/^SHA256:/);
    const banner = read(shell, 'welcome');
    expect(await banner).toContain('welcome to test-host');
    const echo = read(shell, 'ping-123');
    shell.stream.write('ping-123');
    expect(await echo).toContain('ping-123');
    shell.client.end();
  });

  it('accepts a known matching host key without asking again', async () => {
    let asked = false;
    const shell = await openShell(
      session,
      { password: 'pw', knownFingerprint: trusted, onNewHostKey: () => (asked = true) },
      size,
    );
    expect(asked).toBe(false);
    shell.client.end();
  });

  it('refuses a changed host key', async () => {
    await expect(
      openShell(
        session,
        { password: 'pw', knownFingerprint: 'SHA256:somethingelse', onNewHostKey: () => undefined },
        size,
      ),
    ).rejects.toThrow(/Host key .* changed/);
  });

  it('fails cleanly on a wrong password', async () => {
    await expect(
      openShell(session, { password: 'nope', onNewHostKey: () => undefined }, size),
    ).rejects.toThrow(/authentication/i);
  });

  it('fails cleanly when nothing is listening', async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await closeServer(closed);
    await expect(
      openShell({ ...session, port }, { password: 'pw', onNewHostKey: () => undefined }, size),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('SSH through an app-scoped tunnel', () => {
  it('reaches the host only via the VPN SOCKS port', async () => {
    const socks = createSocksServer();
    let tunnelled = 0;
    socks.on('connection', () => tunnelled++);
    const vpn = new VpnManager({
      wireguard: async (_p, port) => {
        await new Promise<void>((r) => socks.listen(port, '127.0.0.1', () => r()));
        return { onExit: () => undefined, stop: () => closeServer(socks) };
      },
      openvpn: () => Promise.reject(new Error('unused')),
      l2tp: () => Promise.reject(new Error('unused')),
    });
    const proxyPort = await vpn.up({ id: 'v', name: 'site', kind: 'wireguard', configPath: '/x' });

    const shell = await openShell(
      session,
      { password: 'pw', proxyPort, onNewHostKey: () => undefined },
      size,
    );
    expect(await read(shell, 'welcome')).toContain('welcome');
    expect(tunnelled).toBe(1);
    shell.client.end();

    await vpn.down('v');
    await expect(
      openShell(session, { password: 'pw', proxyPort, onNewHostKey: () => undefined }, size),
    ).rejects.toThrow();
  });
});
