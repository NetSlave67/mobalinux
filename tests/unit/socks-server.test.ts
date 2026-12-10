import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SocksClient } from 'socks';
import { createSocksServer } from '../../src/main/vpn/socks-server';
import { closeServer, echoServer, listen } from '../helpers/net';

let socks: net.Server;
let echo: net.Server;
let socksPort: number;
let echoPort: number;

beforeAll(async () => {
  socks = createSocksServer();
  echo = echoServer();
  socksPort = await listen(socks);
  echoPort = await listen(echo);
});
afterAll(async () => Promise.all([closeServer(socks), closeServer(echo)]));

function connect(host: string, port: number) {
  return SocksClient.createConnection({
    proxy: { host: '127.0.0.1', port: socksPort, type: 5 },
    command: 'connect',
    destination: { host, port },
    timeout: 5000,
  });
}

function roundTrip(sock: net.Socket, msg: string): Promise<string> {
  return new Promise((resolve) => {
    sock.once('data', (d) => resolve(d.toString()));
    sock.write(msg);
  });
}

function raw(bytes: number[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = net.connect(socksPort, '127.0.0.1', () => s.write(Buffer.from(bytes)));
    let out = Buffer.alloc(0);
    s.on('data', (d: Buffer) => (out = Buffer.concat([out, d])));
    s.on('close', () => resolve(out));
    s.on('error', reject);
    setTimeout(() => s.destroy(), 1000);
  });
}

describe('SOCKS5 server', () => {
  it('relays to an IPv4 target', async () => {
    const { socket } = await connect('127.0.0.1', echoPort);
    expect(await roundTrip(socket, 'ping')).toBe('ping');
    socket.destroy();
  });

  it('resolves domain names on the server side', async () => {
    const { socket } = await connect('localhost', echoPort);
    expect(await roundTrip(socket, 'hello')).toBe('hello');
    socket.destroy();
  });

  it('carries large payloads intact', async () => {
    const { socket } = await connect('127.0.0.1', echoPort);
    const payload = 'x'.repeat(256 * 1024);
    const got = await new Promise<string>((resolve) => {
      let buf = '';
      socket.on('data', (d) => {
        buf += d;
        if (buf.length >= payload.length) resolve(buf);
      });
      socket.write(payload);
    });
    expect(got).toBe(payload);
    socket.destroy();
  });

  it('replies "connection refused" for closed ports', async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await closeServer(closed);
    await expect(connect('127.0.0.1', port)).rejects.toThrow(/refused|Socks5 proxy rejected/i);
  });

  it('rejects clients that only offer username/password auth', async () => {
    const res = await raw([5, 1, 2]);
    expect([...res]).toEqual([5, 0xff]);
  });

  it('rejects BIND and UDP ASSOCIATE', async () => {
    const res = await raw([5, 1, 0, 5, 2, 0, 1, 127, 0, 0, 1, 0, 80]);
    expect([...res.subarray(0, 4)]).toEqual([5, 0, 5, 7]);
  });

  it('rejects unknown address types', async () => {
    const res = await raw([5, 1, 0, 5, 1, 0, 9, 0, 0]);
    expect([...res.subarray(0, 4)]).toEqual([5, 0, 5, 8]);
  });

  it('drops non-SOCKS5 clients', async () => {
    const res = await raw([4, 1, 0, 80, 127, 0, 0, 1, 0]);
    expect(res.length).toBe(0);
  });
});
