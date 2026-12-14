// Live CPU, memory, disk and network figures for the bar under an SSH terminal.
//
// Linux: one long-running command reads /proc every few seconds and prints a block per
// sample, so the server starts no new session per sample (no login noise in its logs).
// RouterOS (MikroTik): no shell, so `/system resource print` every 10 seconds.
// Anything else (switches, firewalls...) is detected as unsupported and left alone.
import type { Client } from 'ssh2';
import type { ServerStats } from '../shared/types';

export const LINUX_EVERY = 3;
export const ROUTEROS_EVERY = 10_000;

// No single quotes inside: it is wrapped in sh -c '...' so it works whatever the login
// shell is (fish, csh...). Only tools BusyBox has too.
const LINUX_SCRIPT = [
  'export LC_ALL=C',
  'while :',
  'do echo @@',
  'head -n 1 /proc/stat',
  'grep -E "^(MemTotal|MemAvailable|MemFree|Buffers|Cached):" /proc/meminfo',
  'df -Pk / 2>/dev/null | tail -n 1',
  'cat /proc/loadavg /proc/uptime',
  'tail -n +3 /proc/net/dev',
  `sleep ${LINUX_EVERY}`,
  'done',
].join('; ');

export interface LinuxSample {
  /** Seconds, local clock. */
  at: number;
  cpuTotal?: number;
  cpuIdle?: number;
  memTotal?: number;
  memAvailable?: number;
  diskUsed?: number;
  diskTotal?: number;
  load?: number;
  uptime?: number;
  rx?: number;
  tx?: number;
}

/** One block of the Linux script's output. */
export function parseLinuxBlock(text: string, at: number): LinuxSample {
  const s: LinuxSample = { at };
  const mem: Record<string, number> = {};
  let rx = 0;
  let tx = 0;
  let sawNet = false;
  const lines = text.split('\n').map((l) => l.trim());
  for (const line of lines) {
    if (line.startsWith('cpu ')) {
      const n = line.split(/\s+/).slice(1).map(Number);
      s.cpuTotal = n.slice(0, 8).reduce((a, b) => a + (b || 0), 0);
      s.cpuIdle = (n[3] || 0) + (n[4] || 0);
    } else if (/^\w+:\s+\d+ kB$/.test(line)) {
      const [k, v] = line.split(/:\s+/);
      mem[k!] = parseInt(v!, 10) * 1024;
    } else if (/^\S+\s+\d+\s+\d+\s+\d+\s+\d+%\s+\//.test(line)) {
      const f = line.split(/\s+/);
      s.diskUsed = Number(f[2]) * 1024;
      s.diskTotal = (Number(f[2]) + Number(f[3])) * 1024;
    } else if (/^\d+\.\d+ \d+\.\d+ \d+\.\d+ \d+\/\d+ \d+$/.test(line)) {
      s.load = Number(line.split(' ')[0]);
    } else if (/^\d+(\.\d+)? \d+(\.\d+)?$/.test(line)) {
      s.uptime = Math.floor(Number(line.split(' ')[0]));
    } else if (/^[^\s:]+:\s*\d/.test(line)) {
      const [name, rest] = line.split(/:(.*)/s);
      if (name === 'lo') continue;
      const f = rest!.trim().split(/\s+/).map(Number);
      if (f.length < 9) continue;
      rx += f[0]!;
      tx += f[8]!;
      sawNet = true;
    }
  }
  if (mem.MemTotal) {
    s.memTotal = mem.MemTotal;
    s.memAvailable =
      mem.MemAvailable ?? (mem.MemFree ?? 0) + (mem.Buffers ?? 0) + (mem.Cached ?? 0);
  }
  if (sawNet) Object.assign(s, { rx, tx });
  return s;
}

/** Figures for the bar; rates and CPU need the previous sample. */
export function linuxStats(prev: LinuxSample | undefined, cur: LinuxSample): ServerStats {
  const out: ServerStats = { kind: 'linux' };
  if (cur.memTotal) {
    out.memTotal = cur.memTotal;
    out.memUsed = cur.memTotal - (cur.memAvailable ?? 0);
  }
  if (cur.diskTotal) Object.assign(out, { diskUsed: cur.diskUsed, diskTotal: cur.diskTotal });
  if (cur.load !== undefined) out.load = cur.load;
  if (cur.uptime !== undefined) out.uptime = cur.uptime;
  if (prev?.cpuTotal !== undefined && cur.cpuTotal !== undefined) {
    const total = cur.cpuTotal - prev.cpuTotal;
    const idle = (cur.cpuIdle ?? 0) - (prev.cpuIdle ?? 0);
    if (total > 0) out.cpu = clamp(Math.round((1 - idle / total) * 100));
  }
  const dt = cur.at - (prev?.at ?? cur.at);
  if (prev?.rx !== undefined && cur.rx !== undefined && dt > 0) {
    // Counters can wrap or reset (interface restarted): never show a negative rate.
    out.rx = Math.max(0, (cur.rx - prev.rx) / dt);
    out.tx = Math.max(0, (cur.tx! - prev.tx!) / dt);
  }
  return out;
}

const UNITS: Record<string, number> = {
  B: 1,
  KIB: 1024,
  MIB: 1024 ** 2,
  GIB: 1024 ** 3,
  TIB: 1024 ** 4,
};

function size(v?: string): number | undefined {
  const m = v && /^([\d.]+)\s*([KMGT]i)?B$/i.exec(v.trim());
  return m ? Number(m[1]) * UNITS[(m[2] ?? '').toUpperCase() + 'B']! : undefined;
}

/** RouterOS uptime like "2w3d04:05:06" or "1d2h3m4s". */
function duration(v?: string): number | undefined {
  if (!v) return undefined;
  let total = 0;
  const units: Record<string, number> = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
  for (const [, n, u] of v.matchAll(/(\d+)([wdhms])/g)) total += Number(n) * units[u!]!;
  const clock = /(\d+):(\d+):(\d+)$/.exec(v);
  if (clock) total += Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  return total || undefined;
}

/** `/system resource print` output. */
export function parseRouterOs(text: string): ServerStats | undefined {
  const f: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*([a-z-]+):\s*(.+?)\s*$/.exec(line);
    if (m) f[m[1]!] = m[2]!;
  }
  if (!('cpu-load' in f)) return undefined;
  const out: ServerStats = { kind: 'routeros' };
  const cpu = parseInt(f['cpu-load']!, 10);
  if (!Number.isNaN(cpu)) out.cpu = clamp(cpu);
  const memTotal = size(f['total-memory']);
  const memFree = size(f['free-memory']);
  if (memTotal && memFree !== undefined)
    Object.assign(out, { memTotal, memUsed: memTotal - memFree });
  const diskTotal = size(f['total-hdd-space']);
  const diskFree = size(f['free-hdd-space']);
  if (diskTotal && diskFree !== undefined) {
    Object.assign(out, { diskTotal, diskUsed: diskTotal - diskFree });
  }
  const up = duration(f.uptime);
  if (up) out.uptime = up;
  return out;
}

const clamp = (n: number): number => Math.min(100, Math.max(0, n));

/** Runs a command to the end and returns what it printed (stdout and stderr). */
function run(client: Client, command: string, timeout = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) return reject(err);
      let out = '';
      const timer = setTimeout(() => (stream.close(), resolve(out)), timeout);
      stream.on('data', (d: Buffer) => (out += d.toString('utf8')));
      stream.stderr.on('data', (d: Buffer) => (out += d.toString('utf8')));
      stream.on('close', () => (clearTimeout(timer), resolve(out)));
    });
  });
}

export interface StatsMonitor {
  stop(): void;
}

/**
 * Starts sampling. onStats gets each sample; onEnd is called once when the monitor stops on
 * its own: unsupported device (supported false) or the channel closed (supported true).
 */
export async function startStats(
  client: Client,
  onStats: (s: ServerStats) => void,
  onEnd: (supported: boolean) => void,
  opts: { routerOsEvery?: number } = {},
): Promise<StatsMonitor> {
  let stopped = false;
  const end = (supported: boolean): void => {
    if (stopped) return;
    stopped = true;
    onEnd(supported);
  };
  const probe = await run(client, 'uname -s').catch(() => '');

  if (/^Linux\s*$/m.test(probe)) {
    return new Promise((resolve, reject) => {
      client.exec(`sh -c '${LINUX_SCRIPT}'`, (err, stream) => {
        if (err) return reject(err);
        let buffer = '';
        let prev: LinuxSample | undefined;
        stream.on('data', (d: Buffer) => {
          buffer += d.toString('utf8');
          const blocks = buffer.split('@@\n');
          buffer = blocks.pop()!; // the block still being written
          for (const block of blocks) {
            if (!block.trim()) continue;
            const cur = parseLinuxBlock(block, Date.now() / 1000);
            onStats(linuxStats(prev, cur));
            prev = cur;
          }
        });
        stream.stderr.resume();
        stream.on('close', () => end(true));
        resolve({
          stop: () => {
            stopped = true;
            stream.close();
          },
        });
      });
    });
  }

  const ros = parseRouterOs(
    await run(client, '/system resource print without-paging').catch(() => ''),
  );
  if (!ros) {
    end(false);
    return { stop: () => undefined };
  }
  onStats(ros);
  const every = opts.routerOsEvery ?? ROUTEROS_EVERY;
  let timer: NodeJS.Timeout;
  const tick = async (): Promise<void> => {
    try {
      const s = parseRouterOs(await run(client, '/system resource print without-paging'));
      if (stopped) return;
      if (s) onStats(s);
      timer = setTimeout(() => void tick(), every);
    } catch {
      end(true);
    }
  };
  timer = setTimeout(() => void tick(), every);
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
