import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SshTabs } from '../../src/main/ssh-tabs';
import type { Session } from '../../src/shared/types';
import { startSshServer, type TestSshServer } from '../helpers/ssh-server';

let server: TestSshServer;
let root: string;
let tabs: SshTabs;
let output: Map<string, string>;
let exits: Map<string, string>;
let logLines: string[];
const size = { cols: 80, rows: 24 };

const waitFor = async (check: () => boolean, ms = 5000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'moba-tabs-'));
  mkdirSync(join(root, 'etc'));
  writeFileSync(join(root, 'etc', 'hosts'), '127.0.0.1 localhost\n');
  server = await startSshServer({ sftpRoot: root, password: 'pw' });
  delete process.env.SSH_AUTH_SOCK;
});
afterAll(async () => {
  server.dropAll();
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  output = new Map();
  exits = new Map();
  logLines = [];
  const session: Session = {
    id: 's1',
    name: 'edge',
    protocol: 'ssh',
    host: '127.0.0.1',
    port: server.port,
    username: 'noc',
  };
  tabs = new SshTabs(
    async (_id, password) => ({ session, opts: { password, onNewHostKey: () => undefined } }),
    {
      data: (id, t) => output.set(id, (output.get(id) ?? '') + t),
      exit: (id, reason) => exits.set(id, reason),
    },
    { write: (scope, msg) => logLines.push(`[${scope}] ${msg}`) },
  );
});

afterEach(async () => {
  tabs.closeAll();
  server.dropAll();
  await waitFor(() => server.connections === 0);
});

describe('SshTabs', () => {
  it('opens a terminal and streams its output', async () => {
    const id = await tabs.open('s1', size, 'pw');
    await waitFor(() => (output.get(id) ?? '').includes('welcome'));
    tabs.write(id, 'echo-me');
    await waitFor(() => output.get(id)!.includes('echo-me'));
    tabs.close(id);
    await waitFor(() => exits.has(id));
    expect(exits.get(id)).toBe('Disconnected');
  });

  it('uses a separate connection for files', async () => {
    const id = await tabs.open('s1', size, 'pw');
    const fs = await tabs.fs(id);
    expect(await fs.list('/')).toHaveLength(1);
    expect(await tabs.fileClient(id)).not.toBe(tabs.terminalClient(id));
    expect(server.connections).toBe(2);
    tabs.close(id);
  });

  it('keeps the terminal alive when the file connection drops, and reopens it', async () => {
    const id = await tabs.open('s1', size, 'pw');
    await (await tabs.fs(id)).list('/');
    const fileClient = (await tabs.fileClient(id))!;
    const closed = new Promise<void>((r) => fileClient.once('close', () => r()));
    server.dropSftp();
    await closed;
    expect(logLines.some((l) => l.includes('file connection closed'))).toBe(true);
    expect(tabs.has(id)).toBe(true);
    expect(exits.has(id)).toBe(false);

    // the next file operation transparently reconnects
    expect((await (await tabs.fs(id)).list('/etc')).map((e) => e.name)).toEqual(['hosts']);
    tabs.write(id, 'still-alive');
    await waitFor(() => output.get(id)!.includes('still-alive'));
    tabs.close(id);
  });

  it('reuses the password typed for the terminal for the file connection', async () => {
    const id = await tabs.open('s1', size, 'pw');
    await expect(tabs.fs(id)).resolves.toBeTruthy();
    tabs.close(id);
  });

  it('closes the file connection with the terminal', async () => {
    const id = await tabs.open('s1', size, 'pw');
    await tabs.fs(id);
    tabs.close(id);
    await waitFor(() => server.connections === 0);
    await expect(tabs.fs(id)).rejects.toThrow(/closed/);
  });

  it('explains a server-side drop', async () => {
    const id = await tabs.open('s1', size, 'pw');
    server.dropAll();
    await waitFor(() => exits.has(id));
    expect(exits.get(id)).toBe('Connection closed by the server');
    expect(logLines.at(-1)).toContain('closed: Connection closed by the server');
  });

  it('reports a normal logout with its exit code', async () => {
    const id = await tabs.open('s1', size, 'pw');
    tabs.write(id, 'exit');
    await waitFor(() => exits.has(id));
    expect(exits.get(id)).toBe('Session ended (exit code 0)');
  });

  it('reconnects a dropped tab under the same id', async () => {
    const id = await tabs.open('s1', size, 'pw');
    server.dropAll();
    await waitFor(() => exits.has(id));
    expect(await tabs.open('s1', size, 'pw', id)).toBe(id);
    await expect(tabs.open('s1', size, 'pw', id)).rejects.toThrow(/already connected/);
    expect(await (await tabs.fs(id)).home()).toBe('/');
    tabs.close(id);
  });

  it('logs failures without the password', async () => {
    await expect(tabs.open('s1', size, 'wrong-secret')).rejects.toThrow(/authentication/i);
    expect(logLines.join('\n')).toContain('failed');
    expect(logLines.join('\n')).not.toContain('wrong-secret');
  });
});
