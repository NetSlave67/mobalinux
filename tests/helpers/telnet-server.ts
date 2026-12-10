// Fake Telnet device: negotiates TTYPE/NAWS/ECHO, asks for a login, then echoes lines.
import net from 'node:net';
import type { AddressInfo } from 'node:net';

const IAC = 255,
  DO = 253,
  WILL = 251,
  SB = 250,
  SE = 240,
  TTYPE = 24,
  NAWS = 31,
  ECHO = 1;

export interface TelnetDevice {
  port: number;
  /** What the client reported. */
  seen: { termType?: string; sizes: [number, number][]; lines: string[] };
  dropAll(): void;
  close(): Promise<void>;
}

export async function startTelnetDevice(
  opts: { username?: string; password?: string } = {},
): Promise<TelnetDevice> {
  const seen: TelnetDevice['seen'] = { sizes: [], lines: [] };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => undefined);
    sock.write(Buffer.from([IAC, DO, TTYPE, IAC, DO, NAWS, IAC, WILL, ECHO]));
    sock.write(Buffer.from([IAC, SB, TTYPE, 1, IAC, SE]));
    let stage: 'user' | 'pass' | 'shell' = opts.username ? 'user' : 'shell';
    sock.write(stage === 'user' ? 'Router login\r\nUsername: ' : 'router# ');
    let line = '';
    sock.on('data', (buf: Buffer) => {
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === IAC && buf[i + 1] === SB) {
          const end = buf.indexOf(SE, i);
          const body = [...buf.subarray(i + 3, end - 1)];
          if (buf[i + 2] === TTYPE) seen.termType = Buffer.from(body.slice(1)).toString();
          if (buf[i + 2] === NAWS)
            seen.sizes.push([body[0] * 256 + body[1], body[2] * 256 + body[3]]);
          i = end;
          continue;
        }
        if (buf[i] === IAC) {
          i += 2;
          continue;
        }
        const ch = String.fromCharCode(buf[i]);
        if (ch === '\n') continue;
        if (ch !== '\r') {
          line += ch;
          if (stage === 'shell') sock.write(ch); // server-side echo
          continue;
        }
        seen.lines.push(line);
        if (stage === 'user') {
          stage = 'pass';
          sock.write('\r\nPassword: ');
        } else if (stage === 'pass') {
          const ok = line === opts.password;
          stage = ok ? 'shell' : 'user';
          sock.write(ok ? '\r\nWelcome\r\nrouter# ' : '\r\n% Login invalid\r\nUsername: ');
        } else if (line === 'exit') {
          sock.end('\r\nbye\r\n');
        } else sock.write('\r\nrouter# ');
        line = '';
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    dropAll: () => sockets.forEach((s) => s.destroy()),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
