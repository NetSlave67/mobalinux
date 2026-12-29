// Runs the real L2TP helper scripts end to end, without root: a user namespace stands in for
// pkexec, and a fake xl2tpd brings up a "ppp0" (a tun device) and writes the DNS server the
// VPN would push. What it checks is everything around pppd: the namespaces, slirp4netns,
// the private /run with our work dir still reachable, DNS, routes, the real SOCKS relay and
// a terminal inside the VPN, and hanging up.
// Skipped where user namespaces or slirp4netns are not available.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createL2tpLauncher } from '../../src/main/vpn/l2tp';
import type { Tunnel } from '../../src/main/vpn/manager';
import { NsShell } from '../../src/main/vpn/ns-shell';
import { which } from '../../src/main/vpn/process';

function canRun(): boolean {
  if (!which('slirp4netns') || !which('setpriv') || !which('ip')) return false;
  try {
    execFileSync('unshare', ['--user', '--map-root-user', '--net', '--mount', 'true']);
    return true;
  } catch {
    return false;
  }
}

const ptyDir = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));

describe.skipIf(!canRun())('L2TP helper scripts (rootless stand-in)', () => {
  let dir: string;
  const oldPath = process.env.PATH;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'moba-l2tp-run-'));
    const bin = join(dir, 'bin');
    execFileSync('mkdir', [bin, join(dir, 'run')]);
    // The relay as the app ships it.
    await build({
      entryPoints: ['src/main/vpn/socks-server.ts'],
      outfile: join(dir, 'socks-server.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      logLevel: 'warning',
    });
    // pkexec: become "root" in a user namespace. uid/gid ($7, $8) become 0, the only ids
    // mapped there. Like pkexec, it waits for the helper.
    writeFileSync(
      join(bin, 'pkexec'),
      `#!/bin/sh
a1=$1 a2=$2 a3=$3 a4=$4 a5=$5 a6=$6
shift 8
exec unshare --user --map-root-user "$a1" "$a2" "$a3" "$a4" "$a5" "$a6" 0 0 "$@"
`,
    );
    // xl2tpd: "dials" by creating ppp0 and writing the DNS server pppd would get. Notes
    // when it is told to hang up, and drops the link when the test asks.
    writeFileSync(
      join(bin, 'xl2tpd'),
      `#!/bin/sh
t=$MOBA_L2TP_TEST
trap 'echo bye > "$t/hung-up"; exit 0' TERM
conf=$3
d=$(dirname "$conf")
ip tuntap add ppp0 mode tun && ip addr add 192.0.2.10/32 dev ppp0 && ip link set ppp0 up
echo "nameserver 192.0.2.53" > "$d/etc-ppp/resolv.conf"
while [ ! -e "$t/drop" ]; do sleep 0.1; done
ip link del ppp0
sleep 600 & wait
`,
    );
    // setpriv: a user namespace can't call setgroups (real root can); run the command as is.
    writeFileSync(
      join(bin, 'setpriv'),
      `#!/bin/sh
while case $1 in --*) true;; *) false;; esac; do shift; done
exec "$@"
`,
    );
    for (const f of ['pkexec', 'xl2tpd', 'setpriv']) chmodSync(join(bin, f), 0o755);
    process.env.PATH = `${bin}${delimiter}${oldPath}`;
    process.env.MOBA_L2TP_TEST = dir;
  });

  afterAll(() => {
    process.env.PATH = oldPath;
    delete process.env.MOBA_L2TP_TEST;
    rmSync(dir, { recursive: true, force: true });
  });

  const freePort = (): Promise<number> =>
    new Promise((r) => {
      const srv = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (srv.address() as net.AddressInfo).port;
        srv.close(() => r(p));
      });
    });

  async function up(routes?: string[]): Promise<{ tunnel: Tunnel; port: number }> {
    for (const f of ['hung-up', 'drop']) rmSync(join(dir, f), { force: true });
    const log: string[] = [];
    const launch = createL2tpLauncher({
      nodePath: process.execPath,
      socksScript: join(dir, 'socks-server.cjs'),
      ptyDir,
      secret: async () => 'pw',
      log: (m) => log.push(m),
      pkexec: join(dir, 'bin', 'pkexec'),
      // Where the app puts it: under /run on most desktops, which the private /run covers.
      runtimeDir: process.env.XDG_RUNTIME_DIR ?? join(dir, 'run'),
    });
    const port = await freePort();
    const tunnel = await launch(
      {
        id: 'v',
        name: 'office',
        kind: 'l2tp',
        configPath: '',
        server: '127.0.0.1',
        username: 'alice',
        ipsec: false,
        routes,
      },
      port,
    ).catch((err: Error) => {
      throw new Error(`${err.message}\n${log.join('\n')}`);
    });
    return { tunnel, port };
  }

  /** Runs script in a terminal inside the tunnel and returns what it printed. */
  function inside(tunnel: Tunnel, script: string): Promise<string> {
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
  function viaSocks(socksPort: number, ip: string, port: number): Promise<string> {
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

  it('comes up with the VPN DNS and default route, and hangs up when stopped', async () => {
    const { tunnel, port } = await up();
    let stopped = false;
    try {
      const listen = `require('net').createServer((s) => s.end('from the VPN side')).listen(9000, '192.0.2.10')`;
      const out = await inside(
        tunnel,
        'cat /etc/resolv.conf; ip route; ss -ltnH; ' +
          `(${process.execPath} -e "${listen}" &); sleep 0.5`,
      );
      expect(out).toContain('nameserver 192.0.2.53');
      expect(out).toMatch(/^default dev ppp0/m);
      // The relay listens on slirp's side only, not on the VPN's.
      expect(out).toContain('10.0.2.100:1080');
      expect(out).not.toMatch(/0\.0\.0\.0:1080|\*:1080/);
      // The SOCKS port reaches into the tunnel.
      expect(await viaSocks(port, '192.0.2.10', 9000)).toBe('from the VPN side');

      await tunnel.stop();
      stopped = true;
      // xl2tpd was asked to hang up (so the server frees the session), and nothing listens.
      expect(existsSync(join(dir, 'hung-up'))).toBe(true);
      await expect(viaSocks(port, '192.0.2.10', 9000)).rejects.toThrow();
    } finally {
      if (!stopped) await tunnel.stop();
    }
  }, 60_000);

  it('routes only the chosen networks (and the VPN DNS) through the tunnel', async () => {
    const { tunnel } = await up(['198.51.100.0/24', '203.0.113.7']);
    try {
      const out = await inside(tunnel, 'ip route');
      expect(out).toMatch(/^198\.51\.100\.0\/24 dev ppp0/m);
      expect(out).toMatch(/^203\.0\.113\.7 dev ppp0/m);
      expect(out).toMatch(/^192\.0\.2\.53 dev ppp0/m);
      expect(out).toMatch(/^default via 10\.0\.2\.2 dev tap0/m);
    } finally {
      await tunnel.stop();
    }
  }, 60_000);

  it('reports a dropped connection, and closes its terminals', async () => {
    const { tunnel } = await up();
    try {
      const closed = new Promise<Error | undefined>((r) => tunnel.onExit(r));
      const terminal = new Promise<string>((resolve) => {
        NsShell.open(
          tunnel.shellSocket!,
          { cols: 80, rows: 24, shell: '/bin/sh', cwd: '/', env: {} },
          'office',
          { data: () => undefined, close: resolve },
        );
      });
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(join(dir, 'drop'), '');
      expect((await closed)?.message).toMatch(/connection dropped/);
      expect(await terminal).toBeTruthy();
    } finally {
      await tunnel.stop();
    }
  }, 60_000);
});
