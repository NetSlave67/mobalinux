import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExternalEdits } from '../../src/main/external-edit';
import type { RemoteFs } from '../../src/main/sftp';

let root: string;
let remote: Map<string, Buffer>;
let opened: string[];
let events: string[];
let edits: ExternalEdits;

const fakeFs = {
  download: async (path: string, local: string) => writeFileSync(local, remote.get(path)!),
  writeFile: async (path: string, data: Buffer) => {
    if (path.includes('readonly')) throw new Error('Permission denied');
    remote.set(path, data);
  },
} as unknown as RemoteFs;

const waitFor = async (check: () => boolean): Promise<void> => {
  const until = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'moba-ext-'));
  remote = new Map([
    ['/etc/motd', Buffer.from('hello\n')],
    ['/etc/readonly.conf', Buffer.from('x')],
  ]);
  opened = [];
  events = [];
  edits = new ExternalEdits(
    async (p) => (opened.push(p), ''),
    {
      uploaded: (tab, path) => events.push(`ok ${tab} ${path}`),
      failed: (tab, path, msg) => events.push(`fail ${tab} ${path} ${msg}`),
    },
    30,
    root,
  );
});
afterEach(async () => {
  await edits.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('ExternalEdits', () => {
  it('opens a local copy and uploads it when saved', async () => {
    const local = await edits.edit('t1', async () => fakeFs, '/etc/motd');
    expect(opened).toEqual([local]);
    expect(local.endsWith('/motd')).toBe(true);
    expect(readFileSync(local, 'utf8')).toBe('hello\n');

    writeFileSync(local, 'changed\n');
    await waitFor(() => events.length > 0);
    expect(events).toEqual(['ok t1 /etc/motd']);
    expect(remote.get('/etc/motd')!.toString()).toBe('changed\n');
  });

  it('follows editors that save by renaming a new file over the old one', async () => {
    const local = await edits.edit('t1', async () => fakeFs, '/etc/motd');
    writeFileSync(`${local}.swp`, 'vim style\n');
    renameSync(`${local}.swp`, local);
    await waitFor(() => events.length > 0);
    expect(remote.get('/etc/motd')!.toString()).toBe('vim style\n');
  });

  it('does not upload when the content did not change', async () => {
    const local = await edits.edit('t1', async () => fakeFs, '/etc/motd');
    writeFileSync(local, 'hello\n');
    await new Promise((r) => setTimeout(r, 150));
    expect(events).toEqual([]);
  });

  it('reports upload failures', async () => {
    const local = await edits.edit('t1', async () => fakeFs, '/etc/readonly.conf');
    writeFileSync(local, 'y');
    await waitFor(() => events.length > 0);
    expect(events[0]).toBe('fail t1 /etc/readonly.conf Permission denied');
  });

  it('reuses the same copy when opened twice', async () => {
    const a = await edits.edit('t1', async () => fakeFs, '/etc/motd');
    const b = await edits.edit('t1', async () => fakeFs, '/etc/motd');
    expect(a).toBe(b);
    expect(opened).toHaveLength(2);
  });

  it('cleans up local copies per tab', async () => {
    const a = await edits.edit('t1', async () => fakeFs, '/etc/motd');
    const b = await edits.edit('t2', async () => fakeFs, '/etc/motd');
    await edits.stop('t1');
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
  });

  it('fails clearly when no app can open the file', async () => {
    const e = new ExternalEdits(async () => 'No application found', events as never, 30, root);
    await expect(e.edit('t1', async () => fakeFs, '/etc/motd')).rejects.toThrow(
      'Could not open an editor: No application found',
    );
    await e.stop();
  });
});
