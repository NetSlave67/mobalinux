import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findFreerdp, launchRdp, rdpArgs } from '../../src/main/rdp';
import type { Session } from '../../src/shared/types';

const session: Session = {
  id: '1',
  name: 'DC01',
  protocol: 'rdp',
  host: '10.1.1.10',
  username: 'admin',
};

describe('rdpArgs', () => {
  it('builds a FreeRDP 3 command line with sane defaults', () => {
    expect(rdpArgs(session, {})).toEqual([
      '/v:10.1.1.10:3389',
      '/title:DC01',
      '/cert:tofu',
      '/dynamic-resolution',
      '+clipboard',
      '/u:admin',
    ]);
  });

  it('adds custom port, password and the VPN proxy', () => {
    const args = rdpArgs({ ...session, port: 3390 }, { password: 'p@ss word', proxyPort: 4100 });
    expect(args).toContain('/v:10.1.1.10:3390');
    expect(args).toContain('/p:p@ss word');
    expect(args).toContain('/proxy:socks5://127.0.0.1:4100');
  });

  it('rejects credentials that would inject extra arguments', () => {
    expect(() => rdpArgs(session, { password: 'x\n/drive:home,/' })).toThrow(/newlines/);
  });
});

describe('findFreerdp', () => {
  it('prefers the SDL client and skips FreeRDP 2', () => {
    const found = findFreerdp(
      (c) => (c === 'xfreerdp' || c === 'xfreerdp3' ? `/usr/bin/${c}` : undefined),
      (bin) => bin.endsWith('3'),
    );
    expect(found).toBe('/usr/bin/xfreerdp3');
    expect(
      findFreerdp(
        () => '/usr/bin/xfreerdp',
        () => false,
      ),
    ).toBeUndefined();
  });
});

describe('launchRdp', () => {
  it('sends arguments over stdin, keeping the password out of argv', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moba-rdp-'));
    try {
      const bin = join(dir, 'fake-freerdp');
      writeFileSync(bin, `#!/bin/sh\necho "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\n`);
      chmodSync(bin, 0o755);
      const child = launchRdp(bin, rdpArgs(session, { password: 'secret' }));
      await new Promise((r) => child.once('exit', r));
      expect(readFileSync(join(dir, 'argv'), 'utf8').trim()).toBe('/args-from:stdin');
      expect(readFileSync(join(dir, 'stdin'), 'utf8')).toContain('/p:secret\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
