// WireGuard runs fully in userspace through wireproxy: no tun device, no root,
// no host routes. The tunnel is only reachable through its local SOCKS5 port.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VpnProfile } from '../../shared/types';
import type { Launcher, Tunnel } from './manager';
import { runUntilReady, which } from './process';

export function wireproxyConfig(wgConfigPath: string, port: number): string {
  return `WGConfig = ${wgConfigPath}\n\n[Socks5]\nBindAddress = 127.0.0.1:${port}\n`;
}

export function createWireguardLauncher(binDirs: string[] = []): Launcher {
  return async (profile: VpnProfile, port: number): Promise<Tunnel> => {
    const bin = which('wireproxy', binDirs);
    if (!bin) throw new Error('wireproxy is not installed (see README: VPN requirements)');

    const dir = mkdtempSync(join(tmpdir(), 'mobalinux-wg-'));
    const conf = join(dir, 'wireproxy.conf');
    writeFileSync(conf, wireproxyConfig(profile.configPath, port), { mode: 0o600 });

    const proc = runUntilReady(bin, ['-c', conf], port);
    const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
    try {
      await proc.ready;
    } catch (err) {
      cleanup();
      throw err;
    }
    return {
      onExit: (cb) =>
        proc.child.once('exit', (code) =>
          cb(code ? new Error(`wireproxy exited (${code})`) : undefined),
        ),
      stop: async () => {
        await proc.stop();
        cleanup();
      },
    };
  };
}
