import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TelnetConnection } from '../../src/main/telnet';
import { createSocksServer } from '../../src/main/vpn/socks-server';
import type { Session } from '../../src/shared/types';
import { closeServer, listen } from '../helpers/net';
import { startTelnetDevice, type TelnetDevice } from '../helpers/telnet-server';

let device: TelnetDevice;
let out: string;
let closed: string | undefined;
let events: { data(t: string): void; close(r: string): void };
const size = { cols: 132, rows: 43 };

const waitFor = async (check: () => boolean, ms = 4000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out; output so far: ${JSON.stringify(out)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

const session = (extra: Partial<Session> = {}): Session => ({
  id: 't',
  name: 'core-sw',
  protocol: 'telnet',
  host: '127.0.0.1',
  port: device.port,
  ...extra,
});

beforeEach(async () => {
  out = '';
  closed = undefined;
  let live = true;
  events = {
    data: (t) => live && (out += t),
    close: (r) => live && (closed = r),
  };
  stopListening = () => (live = false);
  device = await startTelnetDevice({ username: 'noc', password: 'pw' });
});
let stopListening = (): void => undefined;
afterEach(async () => {
  stopListening();
  device.dropAll();
  await device.close();
});

describe('TelnetConnection', () => {
  it('logs in automatically and reports terminal type and size', async () => {
    const conn = await TelnetConnection.open(
      session({ username: 'noc' }),
      { password: 'pw', size },
      events,
    );
    await waitFor(() => out.includes('router# '));
    expect(out).toContain('Welcome');
    expect(device.seen.lines.slice(0, 2)).toEqual(['noc', 'pw']);
    expect(device.seen.termType).toBe('XTERM-256COLOR');
    expect(device.seen.sizes[0]).toEqual([132, 43]);
    conn.close();
  });

  it('leaves the login to the user without saved credentials', async () => {
    const conn = await TelnetConnection.open(session(), { size }, events);
    await waitFor(() => out.includes('Username: '));
    conn.write('noc\r');
    await waitFor(() => out.includes('Password: '));
    conn.write('pw\r');
    await waitFor(() => out.includes('Welcome'));
    conn.write('show version');
    await waitFor(() => out.includes('show version'));
    conn.close();
    await waitFor(() => closed !== undefined);
    expect(closed).toBe('Disconnected');
  });

  it('sends window size changes', async () => {
    const conn = await TelnetConnection.open(session(), { size }, events);
    await waitFor(() => device.seen.sizes.length === 1);
    conn.resize(200, 50);
    await waitFor(() => device.seen.sizes.length === 2);
    expect(device.seen.sizes[1]).toEqual([200, 50]);
    conn.close();
  });

  it('explains when the device ends or drops the session', async () => {
    const conn = await TelnetConnection.open(
      session({ username: 'noc' }),
      { password: 'pw', size },
      events,
    );
    await waitFor(() => out.includes('router# '));
    conn.write('exit\r');
    await waitFor(() => closed !== undefined);
    expect(closed).toBe('Connection closed by the device');
  });

  it('fails clearly when nothing listens', async () => {
    const dead = net.createServer();
    const port = await listen(dead);
    await closeServer(dead);
    await expect(TelnetConnection.open(session({ port }), { size }, events)).rejects.toThrow(
      /ECONNREFUSED/,
    );
  });

  it('connects through a VPN SOCKS port', async () => {
    const socks = createSocksServer();
    let tunnelled = 0;
    socks.on('connection', () => tunnelled++);
    const proxyPort = await listen(socks);
    try {
      const conn = await TelnetConnection.open(
        session({ username: 'noc' }),
        { password: 'pw', proxyPort, size },
        events,
      );
      await waitFor(() => out.includes('Welcome'));
      expect(tunnelled).toBe(1);
      conn.close();
    } finally {
      await closeServer(socks);
    }
  });
});
