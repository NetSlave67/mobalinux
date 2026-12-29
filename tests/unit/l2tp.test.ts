import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createL2tpLauncher,
  HELPER,
  INNER,
  pkexecError,
  pppOptions,
  pppQuote,
  swanctlConf,
  xl2tpdConf,
} from '../../src/main/vpn/l2tp';
import type { VpnProfile } from '../../src/shared/types';

describe('L2TP configuration', () => {
  it('quotes pppd values so they cannot add options', () => {
    expect(pppQuote('alice')).toBe('"alice"');
    expect(pppQuote('pa"ss\\word')).toBe('"pa\\"ss\\\\word"');
    expect(() => pppQuote('x\nplugin evil.so')).toThrow(/one line/);
  });

  it('writes pppd options with the credentials and no default route', () => {
    const text = pppOptions('bob', 's3cret "x"', '/run/user/1/d');
    expect(text).toContain('name "bob"');
    expect(text).toContain('password "s3cret \\"x\\""');
    expect(text).toContain('nodefaultroute');
    expect(text).toContain('logfile /run/user/1/d/pppd.log');
  });

  it('points xl2tpd at the server and the pppd options', () => {
    const text = xl2tpdConf('203.0.113.7', '/d');
    expect(text).toContain('lns = 203.0.113.7');
    expect(text).toContain('pppoptfile = /d/ppp-options');
  });

  it('stores the pre-shared key as hex, so no character can break the file', () => {
    const psk = 'a"b}\n{c';
    const text = swanctlConf('203.0.113.7', psk);
    expect(text).toContain(`secret = 0x${Buffer.from(psk).toString('hex')}`);
    expect(text).not.toContain(psk);
    expect(text).toContain('remote_addrs = 203.0.113.7');
    expect(text).toContain('mode = transport');
  });

  it('explains pkexec exit codes', () => {
    expect(pkexecError(126)).toMatch(/cancelled/);
    expect(pkexecError(127)).toMatch(/Not authorized/);
    expect(pkexecError(1)).toBeUndefined();
  });

  it('ships helper scripts that parse', () => {
    for (const script of [HELPER, INNER]) {
      expect(() => execFileSync('sh', ['-n', '-c', script])).not.toThrow();
    }
  });
});

describe('L2TP launcher (fake pkexec)', () => {
  let dir: string;
  const profile: VpnProfile = {
    id: 'v1',
    name: 'office',
    kind: 'l2tp',
    configPath: '',
    server: '127.0.0.1',
    username: 'alice',
    ipsec: true,
  };
  const secrets: Record<string, string> = { 'vpn-v1-password': 'pw', 'vpn-v1-psk': 'key' };

  // Stands in for pkexec + the root helper: reports progress like the helper does, and
  // stops when its stdin closes. $6 is the work dir (after /bin/sh -c HELPER sh INNER).
  const FAKE = `#!/bin/sh
dir=$6
[ "$5" = "$EXPECT_INNER" ] || { echo "ERROR inner script not passed"; exit 1; }
case "$FAKE_MODE" in
  cancel) exit 126 ;;
  fail) echo "ERROR IPsec failed: check the server address and the pre-shared key"; echo "  charon.log: no proposal"; exit 1 ;;
esac
# Before READY: the test reads it as soon as the tunnel is up.
ls "$dir" > "$dir/../seen"
echo NET-READY
echo "STEP Starting L2TP"
echo READY
cat >/dev/null
echo stopped > "$dir/../stopped"
`;

  const make = (log: string[] = []) => {
    const pkexec = join(dir, 'pkexec');
    writeFileSync(pkexec, FAKE);
    chmodSync(pkexec, 0o755);
    const forwards: number[] = [];
    const launch = createL2tpLauncher({
      nodePath: process.execPath,
      socksScript: '/x/socks-server.cjs',
      secret: async (id) => secrets[id],
      log: (m) => log.push(m),
      pkexec,
      runtimeDir: join(dir, 'run'),
      addForward: async (_api, port) => void forwards.push(port),
    });
    return { launch, forwards };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'moba-l2tp-'));
    execFileSync('mkdir', [join(dir, 'run')]);
    process.env.EXPECT_INNER = INNER;
    delete process.env.FAKE_MODE;
  });
  afterEach(() => {
    delete process.env.EXPECT_INNER;
    delete process.env.FAKE_MODE;
    rmSync(dir, { recursive: true, force: true });
  });

  it('connects, forwards the SOCKS port, and cleans up its secrets on stop', async () => {
    const log: string[] = [];
    const { launch, forwards } = make(log);
    const tunnel = await launch(profile, 41234);
    expect(forwards).toEqual([41234]);
    expect(log).toContain('office: Starting L2TP');
    const seen = readFileSync(join(dir, 'run', 'seen'), 'utf8');
    for (const f of ['ppp-options', 'xl2tpd.conf', 'swanctl.conf', 'strongswan.conf']) {
      expect(seen).toContain(f);
    }
    await tunnel.stop();
    expect(existsSync(join(dir, 'run', 'stopped'))).toBe(true);
    // Only the fake's own files are left: the work dir with the secrets is gone.
    expect(
      execFileSync('ls', [join(dir, 'run')])
        .toString()
        .split('\n')
        .sort(),
    ).toEqual(['', 'seen', 'stopped']);
  });

  it('keeps the secrets readable by the user only', async () => {
    const { launch } = make();
    process.env.FAKE_MODE = '';
    const pending = launch(profile, 1);
    // The work dir exists while connecting; check its mode once the fake reports.
    const tunnel = await pending;
    const work = execFileSync('ls', [join(dir, 'run')])
      .toString()
      .split('\n')
      .find((n) => n.startsWith('mobalinux-l2tp-'))!;
    expect(statSync(join(dir, 'run', work)).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'run', work, 'ppp-options')).mode & 0o777).toBe(0o600);
    await tunnel.stop();
  });

  it('reports the helper error and its log lines', async () => {
    const log: string[] = [];
    const { launch } = make(log);
    process.env.FAKE_MODE = 'fail';
    await expect(launch(profile, 1)).rejects.toThrow(/IPsec failed/);
    expect(log).toContain('office: charon.log: no proposal');
  });

  it('says so when the password prompt is cancelled', async () => {
    const { launch } = make();
    process.env.FAKE_MODE = 'cancel';
    await expect(launch(profile, 1)).rejects.toThrow(/cancelled/);
  });

  it('needs the saved password, and the key for IPsec', async () => {
    const { launch } = make();
    await expect(launch({ ...profile, id: 'other' }, 1)).rejects.toThrow(/password/);
    secrets['vpn-v2-password'] = 'pw';
    await expect(launch({ ...profile, id: 'v2' }, 1)).rejects.toThrow(/pre-shared key/);
    const plain = await launch({ ...profile, id: 'v2', ipsec: false }, 1);
    await plain.stop();
  });
});
