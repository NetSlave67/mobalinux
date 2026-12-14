// The stats bar's sampling against an SSH server: the real Linux script run on this
// machine, a RouterOS stand-in, and a device that supports neither.
import { afterEach, describe, expect, it } from 'vitest';
import { SshTabs } from '../../src/main/ssh-tabs';
import type { ServerStats, Session } from '../../src/shared/types';
import { startSshServer, type TestSshServer } from '../helpers/ssh-server';

let server: TestSshServer | undefined;
let tabs: SshTabs | undefined;

const waitFor = async (check: () => boolean, ms = 10_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

async function open(exec: NonNullable<Parameters<typeof startSshServer>[0]>['exec']) {
  server = await startSshServer({ exec });
  delete process.env.SSH_AUTH_SOCK;
  const session: Session = {
    id: 's',
    name: 'srv',
    protocol: 'ssh',
    host: '127.0.0.1',
    port: server.port,
  };
  const samples: (ServerStats | null)[] = [];
  tabs = new SshTabs(async () => ({ session, opts: { onNewHostKey: () => undefined } }), {
    data: () => undefined,
    exit: () => undefined,
    stats: (_id, s) => samples.push(s),
  });
  const id = await tabs.open('s', { cols: 80, rows: 24 });
  tabs.startStats(id);
  return { id, samples };
}

afterEach(async () => {
  tabs?.closeAll();
  server?.dropAll();
  await server?.close();
});

describe('server stats', () => {
  it('reads a Linux server with the real script, CPU and network from the second sample', async () => {
    const { samples } = await open('local');
    await waitFor(() => samples.length >= 2);
    const [first, second] = samples as ServerStats[];
    expect(first!.kind).toBe('linux');
    expect(first!.memTotal).toBeGreaterThan(0);
    expect(first!.memUsed).toBeGreaterThan(0);
    expect(first!.diskTotal).toBeGreaterThan(0);
    expect(first!.uptime).toBeGreaterThan(0);
    expect(first!.cpu).toBeUndefined();
    expect(second!.cpu).toBeGreaterThanOrEqual(0);
    expect(second!.cpu).toBeLessThanOrEqual(100);
    expect(second!.rx).toBeGreaterThanOrEqual(0);
  }, 15_000);

  it('reads a MikroTik router through /system resource print', async () => {
    const commands: string[] = [];
    const { samples } = await open((cmd) => {
      commands.push(cmd);
      return cmd.startsWith('/system resource print')
        ? 'uptime: 3d01:02:03\ncpu-load: 12%\nfree-memory: 100.0MiB\ntotal-memory: 128.0MiB\n'
        : 'bad command name uname (line 1 column 1)\n';
    });
    await waitFor(() => samples.length >= 1);
    expect(samples[0]).toMatchObject({ kind: 'routeros', cpu: 12, memTotal: 128 * 1024 ** 2 });
    expect(commands).toEqual(['uname -s', '/system resource print without-paging']);
  });

  it('hides the bar on a device that supports neither, and asks nothing more', async () => {
    const commands: string[] = [];
    const { samples } = await open((cmd) => (commands.push(cmd), '% Invalid input\n'));
    await waitFor(() => samples.length >= 1);
    expect(samples).toEqual([null]);
    await new Promise((r) => setTimeout(r, 300));
    expect(commands).toHaveLength(2);
  });
});
