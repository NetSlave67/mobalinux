import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bundle,
  detectManager,
  install,
  installPlan,
  missingError,
  missingFeature,
  PACKAGES,
} from '../../src/main/packages';
import { INSTALL_MARKER } from '../../src/shared/install';

describe('missing-tool errors', () => {
  it('carry the feature through IPC as text', () => {
    const err = missingError('rdp', 'FreeRDP 3 is not installed.');
    const overIpc = `Error invoking remote method 'rdp:open': Error: ${err.message}`;
    expect(missingFeature(overIpc)).toBe('rdp');
    expect(missingFeature('FreeRDP 3 is not installed.')).toBeUndefined();
    expect(missingFeature('x [install:toString]')).toBeUndefined();
  });

  it('carry every feature, the window strips the marker and reads it the same way', () => {
    for (const feature of Object.keys(PACKAGES) as (keyof typeof PACKAGES)[]) {
      const err = missingError(feature, 'L2TP needs xl2tpd.');
      const overIpc = `Error invoking remote method 'vpn:up': Error: ${err.message}`;
      expect(missingFeature(overIpc)).toBe(feature);
      expect(INSTALL_MARKER.exec(overIpc)?.[1]).toBe(feature);
      expect(err.message.replace(INSTALL_MARKER, '')).toBe('L2TP needs xl2tpd.');
    }
  });
});

describe('install plan', () => {
  it('names every package for every supported distro', () => {
    for (const byManager of Object.values(PACKAGES)) {
      for (const pkgs of Object.values(byManager)) expect(pkgs.length).toBeGreaterThan(0);
    }
  });

  it('prefers apt, then pacman, dnf and zypper', () => {
    expect(detectManager((c) => (c === 'pacman' ? '/usr/bin/pacman' : undefined))).toBe('pacman');
    expect(detectManager((c) => (['dnf', 'apt-get'].includes(c) ? `/x/${c}` : undefined))).toBe(
      'apt',
    );
    expect(detectManager(() => undefined)).toBeUndefined();
  });

  it('shows the command, with L2TP added for IPsec', () => {
    const plan = installPlan(bundle('ipsec'), 'apt', '/usr/bin/pkexec');
    expect(plan.command).toBe(
      'sudo apt install xl2tpd ppp slirp4netns strongswan-swanctl strongswan-charon',
    );
    expect(installPlan(['rdp'], 'pacman', '/usr/bin/pkexec').command).toBe(
      'sudo pacman -S --needed freerdp',
    );
  });

  it('explains when it cannot install from here', () => {
    expect(installPlan(['rdp'], null, '/usr/bin/pkexec').manual).toMatch(/package manager/);
    const noPolkit = installPlan(['rdp'], 'dnf', null);
    expect(noPolkit.command).toBeUndefined();
    expect(noPolkit.manual).toContain('sudo dnf install freerdp');
  });
});

describe('install (fake pkexec)', () => {
  let dir: string;
  // Records what would run as root instead of running it.
  const fake = (body: string): string => {
    const bin = join(dir, 'pkexec');
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };

  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'moba-pkg-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('runs the package manager through pkexec with the packages', async () => {
    const log: string[] = [];
    await install(['openvpn'], {
      manager: 'pacman',
      pkexec: fake('echo installed'),
      log: (l) => log.push(l),
    });
    const args = readFileSync(join(dir, 'args'), 'utf8').trim().split('\n');
    expect(args.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    expect(args[2]).toContain('pacman -S --needed --noconfirm');
    expect(args.slice(4)).toEqual(['openvpn', 'slirp4netns']);
    expect(log).toEqual(['installed']);
  });

  it('retries apt after refreshing the package lists', () => {
    // The script itself, run with stand-ins for apt-get.
    return install(['rdp'], { manager: 'apt', pkexec: fake('exit 0') }).then(() => {
      const script = readFileSync(join(dir, 'args'), 'utf8');
      expect(script).toContain('DEBIAN_FRONTEND=noninteractive');
      expect(script).toMatch(/\|\| \{ apt-get update && apt-get install/);
    });
  });

  it('reports a cancelled prompt and failures with their output', async () => {
    await expect(install(['rdp'], { manager: 'dnf', pkexec: fake('exit 126') })).rejects.toThrow(
      /cancelled/,
    );
    await expect(
      install(['rdp'], {
        manager: 'dnf',
        pkexec: fake('echo "No match for argument: freerdp"; exit 1'),
      }),
    ).rejects.toThrow(/freerdp is not available for this version/);
    await expect(
      install(['rdp'], {
        manager: 'apt',
        pkexec: fake('echo "E: Unable to locate package freerdp3-x11"; exit 100'),
      }),
    ).rejects.toThrow(/freerdp3-x11 is not available.*bookworm-backports/);
    await expect(
      install(['rdp'], {
        manager: 'apt',
        pkexec: fake('echo "E: dpkg was interrupted"; exit 100'),
      }),
    ).rejects.toThrow(/Installing failed \(100\):\nE: dpkg was interrupted/);
  });
});
