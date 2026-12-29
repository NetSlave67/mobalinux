// Shared by the VPN integration tests: the real relay, a terminal inside, SOCKS from outside.
import net from 'node:net';
import { build } from 'esbuild';
import type { Tunnel } from '../../src/main/vpn/manager';
import { NsShell } from '../../src/main/vpn/ns-shell';

/** The SOCKS relay as the app ships it. */
export async function buildRelay(outfile: string): Promise<void> {
  await build({
    entryPoints: ['src/main/vpn/socks-server.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    logLevel: 'warning',
  });
}

/** Runs script in a terminal inside the tunnel and returns what it printed. */
export function inside(tunnel: Tunnel, script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    const shell = NsShell.open(
      tunnel.shellSocket!,
      { cols: 200, rows: 50, shell: '/bin/sh', cwd: '/', env: { PATH: process.env.PATH! } },
      'office',
      {
        data: (d) => {
          out += d;
          if (out.includes('__END__\r\n')) {
            shell.close();
            // Plain text: no colours (ip colours its output on a terminal), \n line ends.
            const end = out.lastIndexOf('__END__');
            const text = out.slice(out.lastIndexOf('__BEGIN__\r\n', end) + 11, end);
            // eslint-disable-next-line no-control-regex -- terminal escape sequences
            resolve(text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\r/g, ''));
          }
        },
        close: (reason) => reject(new Error(`${reason}\n${out}`)),
      },
    );
    setTimeout(() => reject(new Error(`No end marker. Output:\n${JSON.stringify(out)}`)), 10_000);
    // Split markers: the echoed command line must not count. (A prompt may come out
    // after the echo, so the output starts at the BEGIN line, not after the command.)
    shell.write(`echo __BEG""IN__; ${script}; echo __EN""D__\n`);
  });
}

/** CONNECT through the SOCKS port to ip:port, returns what the other end sent. */
export function viaSocks(socksPort: number, ip: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socksPort, '127.0.0.1');
    let stage = 0;
    let data = Buffer.alloc(0);
    sock.on('connect', () => sock.write(Buffer.from([5, 1, 0])));
    sock.on('data', (d: Buffer) => {
      data = Buffer.concat([data, d]);
      if (stage === 0 && data.length >= 2) {
        data = data.subarray(2);
        stage = 1;
        const p = Buffer.alloc(2);
        p.writeUInt16BE(port);
        sock.write(Buffer.from([5, 1, 0, 1, ...ip.split('.').map(Number), ...p]));
      }
      if (stage === 1 && data.length >= 10) {
        if (data[1] !== 0) return reject(new Error(`SOCKS reply ${data[1]}`));
        data = data.subarray(10);
        stage = 2;
      }
    });
    sock.on('end', () => resolve(data.toString()));
    sock.on('error', reject);
  });
}
