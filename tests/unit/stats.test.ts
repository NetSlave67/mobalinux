import { describe, expect, it } from 'vitest';
import { linuxStats, parseLinuxBlock, parseRouterOs } from '../../src/main/stats';
import { shellEnv, userShell } from '../../src/main/local-shell';
import { formatUptime } from '../../src/shared/format';

const block = (cpu: string, rx: number, tx: number) => `cpu  ${cpu}
MemTotal:        8000000 kB
MemFree:          500000 kB
MemAvailable:    6000000 kB
Buffers:          100000 kB
Cached:          2000000 kB
/dev/sda2        100000000 40000000 60000000  40% /
0.42 0.30 0.25 2/345 6789
123456.78 400000.00
    lo: 999999 10 0 0 0 0 0 0 999999 10 0 0 0 0 0 0
  eth0: ${rx} 100 0 0 0 0 0 0 ${tx} 80 0 0 0 0 0 0
 wlan0: 1000 5 0 0 0 0 0 0 2000 5 0 0 0 0 0 0
`;

describe('Linux stats', () => {
  it('reads memory, disk, load and uptime from one sample', () => {
    const s = linuxStats(undefined, parseLinuxBlock(block('100 0 100 800 0 0 0 0 0 0', 0, 0), 10));
    expect(s).toEqual({
      kind: 'linux',
      memTotal: 8000000 * 1024,
      memUsed: 2000000 * 1024,
      diskUsed: 40000000 * 1024,
      diskTotal: 100000000 * 1024,
      load: 0.42,
      uptime: 123456,
    });
  });

  it('works out CPU and network rates from two samples, ignoring loopback', () => {
    const a = parseLinuxBlock(block('100 0 100 800 0 0 0 0 0 0', 1_000_000, 50_000), 10);
    const b = parseLinuxBlock(block('175 0 125 900 0 0 0 0 0 0', 1_300_000, 80_000), 13);
    const s = linuxStats(a, b);
    expect(s.cpu).toBe(50); // 100 busy of 200 jiffies
    expect(s.rx).toBeCloseTo(100_000); // (300000 bytes on eth0) / 3 s
    expect(s.tx).toBeCloseTo(10_000);
  });

  it('never shows a negative rate when counters reset', () => {
    const a = parseLinuxBlock(block('1 0 1 8 0 0 0 0', 9_000_000, 9_000_000), 1);
    const b = parseLinuxBlock(block('2 0 2 9 0 0 0 0', 100, 100), 4);
    expect(linuxStats(a, b)).toMatchObject({ rx: 0, tx: 0 });
  });

  it('falls back to free + buffers + cache on old kernels without MemAvailable', () => {
    const old = block('1 0 1 8 0 0 0 0', 0, 0).replace(/MemAvailable.*\n/, '');
    expect(linuxStats(undefined, parseLinuxBlock(old, 0)).memUsed).toBe((8000000 - 2600000) * 1024);
  });
});

describe('RouterOS stats', () => {
  const print = `                   uptime: 2w3d04:05:06
                  version: 7.16.1 (stable)
               build-time: 2024-10-10 14:03:32
               free-memory: 180.6MiB
              total-memory: 256.0MiB
                       cpu: ARMv7
                 cpu-count: 4
                  cpu-load: 7%
            free-hdd-space: 2.1MiB
           total-hdd-space: 16.0MiB
`;

  it('reads /system resource print', () => {
    const s = parseRouterOs(print)!;
    expect(s.kind).toBe('routeros');
    expect(s.cpu).toBe(7);
    expect(s.memTotal).toBe(256 * 1024 ** 2);
    expect(s.memUsed).toBeCloseTo((256 - 180.6) * 1024 ** 2);
    expect(s.diskTotal).toBe(16 * 1024 ** 2);
    expect(s.uptime).toBe(2 * 604800 + 3 * 86400 + 4 * 3600 + 5 * 60 + 6);
  });

  it('reads the older uptime style', () => {
    expect(parseRouterOs('cpu-load: 1%\nuptime: 1d2h3m4s')!.uptime).toBe(86400 + 7200 + 180 + 4);
  });

  it('says unsupported for anything else', () => {
    expect(parseRouterOs('% Invalid input detected at marker.')).toBeUndefined();
    expect(parseRouterOs('')).toBeUndefined();
  });
});

it('formats uptime briefly', () => {
  expect(formatUptime(59)).toBe('0m');
  expect(formatUptime(3 * 3600 + 7 * 60)).toBe('3h 7m');
  expect(formatUptime(12 * 86400 + 5 * 3600)).toBe('12d 5h');
});

describe('local shell', () => {
  it('uses the login shell, or bash when SHELL is unset or odd', () => {
    expect(userShell({ SHELL: '/usr/bin/fish' })).toBe('/usr/bin/fish');
    expect(userShell({})).toBe('/bin/bash');
    expect(userShell({ SHELL: 'fish' })).toBe('/bin/bash');
  });

  it("drops the app's own variables and the AppImage's libraries", () => {
    const env = shellEnv({
      HOME: '/home/u',
      ELECTRON_RUN_AS_NODE: '1',
      MOBALINUX_DATA_DIR: '/x',
      APPIMAGE: '/a/MobaLinux.AppImage',
      APPDIR: '/tmp/.mount_Moba',
      LD_LIBRARY_PATH: '/tmp/.mount_Moba/usr/lib:/opt/lib',
    });
    expect(env).toMatchObject({
      HOME: '/home/u',
      TERM: 'xterm-256color',
      LD_LIBRARY_PATH: '/opt/lib',
    });
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.MOBALINUX_DATA_DIR).toBeUndefined();
  });
});
