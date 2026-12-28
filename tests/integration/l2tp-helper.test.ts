// Runs the real L2TP helper scripts end to end, without root: a user namespace stands in for
// pkexec, and a fake xl2tpd brings up a "ppp0" (a tun device) and writes the DNS server the
// VPN would push. What it checks is everything around pppd: the namespaces, slirp4netns,
// the private /run with our work dir still reachable, DNS, routes, and the SOCKS forward.
// Skipped where user namespaces or slirp4netns are not available.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createL2tpLauncher } from '../../src/main/vpn/l2tp';
import type { Tunnel } from '../../src/main/vpn/manager';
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

describe.skipIf(!canRun())('L2TP helper scripts (rootless stand-in)', () => {
  let dir: string;
  const oldPath = process.env.PATH;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'moba-l2tp-run-'));
    const bin = join(dir, 'bin');
    execFileSync('mkdir', [bin, join(dir, 'run')]);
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
    // The "SOCKS server": answers with what the namespace looks like from inside, and says
    // READY once listening, like the real one.
    writeFileSync(
      join(dir, 'probe.cjs'),
      `const net = require('net'), fs = require('fs'), cp = require('child_process');
net.createServer((s) => s.end(JSON.stringify({
  resolv: fs.readFileSync('/etc/resolv.conf', 'utf8'),
  routes: cp.execSync('ip route').toString(),
}))).listen(Number(process.argv[3]), process.argv[2], () => console.log('READY'));`,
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

  async function up(): Promise<{ tunnel: Tunnel; port: number }> {
    for (const f of ['hung-up', 'drop']) rmSync(join(dir, f), { force: true });
    const log: string[] = [];
    const launch = createL2tpLauncher({
      nodePath: process.execPath,
      socksScript: join(dir, 'probe.cjs'),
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
      },
      port,
    ).catch((err: Error) => {
      throw new Error(`${err.message}\n${log.join('\n')}`);
    });
    return { tunnel, port };
  }

  const ask = (port: number): Promise<string> =>
    new Promise((resolve, reject) => {
      let data = '';
      const sock = net.connect(port, '127.0.0.1');
      sock.on('data', (d) => (data += d));
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });

  it('comes up with the VPN DNS and default route, and hangs up when stopped', async () => {
    const { tunnel, port } = await up();
    let stopped = false;
    try {
      const inside = JSON.parse(await ask(port)) as { resolv: string; routes: string };
      expect(inside.resolv).toContain('nameserver 192.0.2.53');
      expect(inside.routes).toMatch(/^default dev ppp0/m);
      await tunnel.stop();
      stopped = true;
      // xl2tpd was asked to hang up (so the server frees the session), and nothing listens.
      expect(existsSync(join(dir, 'hung-up'))).toBe(true);
      await expect(ask(port)).rejects.toThrow();
    } finally {
      if (!stopped) await tunnel.stop();
    }
  }, 60_000);

  it('reports a dropped connection', async () => {
    const { tunnel } = await up();
    try {
      const closed = new Promise<Error | undefined>((r) => tunnel.onExit(r));
      writeFileSync(join(dir, 'drop'), '');
      expect((await closed)?.message).toMatch(/connection dropped/);
    } finally {
      await tunnel.stop();
    }
  }, 60_000);
});
