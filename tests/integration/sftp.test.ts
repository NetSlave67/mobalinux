import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openShell, type SshShell } from '../../src/main/ssh';
import { MAX_EDIT_BYTES, RemoteFs, openSftp } from '../../src/main/sftp';
import { startSshServer, type TestSshServer } from '../helpers/ssh-server';

let root: string;
let local: string;
let server: TestSshServer;
let shell: SshShell;
let fs: RemoteFs;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'moba-sftp-root-'));
  server = await startSshServer({ sftpRoot: root });
  delete process.env.SSH_AUTH_SOCK;
  shell = await openShell(
    { id: 's', name: 't', protocol: 'ssh', host: '127.0.0.1', port: server.port },
    { onNewHostKey: () => undefined },
    { cols: 80, rows: 24 },
  );
  fs = new RemoteFs(await openSftp(shell.client));
});
afterAll(async () => {
  shell.client.end();
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
  local = mkdtempSync(join(tmpdir(), 'moba-sftp-local-'));
});
afterEach(() => rmSync(local, { recursive: true, force: true }));

describe('RemoteFs over a real SFTP channel', () => {
  it('reports the home folder', async () => {
    expect(await fs.home()).toBe('/');
  });

  it('lists folders first, then files in natural order, without . and ..', async () => {
    mkdirSync(join(root, 'zeta'));
    mkdirSync(join(root, 'alpha'));
    writeFileSync(join(root, 'file10.txt'), 'x');
    writeFileSync(join(root, 'file2.txt'), 'hello');
    const entries = await fs.list('/');
    expect(entries.map((e) => `${e.type}:${e.name}`)).toEqual([
      'dir:alpha',
      'dir:zeta',
      'file:file2.txt',
      'file:file10.txt',
    ]);
    expect(entries[2].size).toBe(5);
    expect(entries[2].mtime).toBeGreaterThan(1_600_000_000);
  });

  it('treats symlinks to folders as folders but remembers they are links', async () => {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'shortcut'));
    const link = (await fs.list('/')).find((e) => e.name === 'shortcut')!;
    expect(link).toMatchObject({ type: 'dir', link: true });
    await fs.remove('/', link);
    expect(existsSync(join(root, 'shortcut'))).toBe(false);
    expect(existsSync(join(root, 'real'))).toBe(true);
  });

  it('fails clearly for a missing folder', async () => {
    await expect(fs.list('/nope')).rejects.toThrow(/No such file/i);
  });

  it('reads and writes text in place, keeping permissions', async () => {
    writeFileSync(join(root, 'nginx.conf'), 'worker_processes 1;\n', { mode: 0o640 });
    expect(await fs.readText('/nginx.conf')).toBe('worker_processes 1;\n');
    await fs.writeText('/nginx.conf', 'worker_processes auto;\n# ünïcode ✓\n');
    expect(readFileSync(join(root, 'nginx.conf'), 'utf8')).toBe(
      'worker_processes auto;\n# ünïcode ✓\n',
    );
    expect(statSync(join(root, 'nginx.conf')).mode & 0o777).toBe(0o640);
  });

  it('writes shorter content without leaving old bytes behind', async () => {
    writeFileSync(join(root, 'a.txt'), 'a long original line');
    await fs.writeText('/a.txt', 'short');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('short');
  });

  it('refuses to edit binaries, folders and huge files', async () => {
    writeFileSync(join(root, 'bin'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1]));
    writeFileSync(join(root, 'big.log'), Buffer.alloc(MAX_EDIT_BYTES + 1, 'a'));
    mkdirSync(join(root, 'dir'));
    await expect(fs.readText('/bin')).rejects.toThrow(/binary/);
    await expect(fs.readText('/big.log')).rejects.toThrow(/too large/);
    await expect(fs.readText('/dir')).rejects.toThrow(/folder/);
  });

  it('downloads and uploads files byte for byte', async () => {
    const payload = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) % 256;
    writeFileSync(join(root, 'backup.tar'), payload);

    await fs.download('/backup.tar', join(local, 'backup.tar'));
    expect(readFileSync(join(local, 'backup.tar')).equals(payload)).toBe(true);

    mkdirSync(join(root, 'uploads'));
    const dest = await fs.upload(join(local, 'backup.tar'), '/uploads');
    expect(dest).toBe('/uploads/backup.tar');
    expect(readFileSync(join(root, 'uploads', 'backup.tar')).equals(payload)).toBe(true);
  });

  it('downloads and uploads whole folders, reporting progress', async () => {
    mkdirSync(join(root, 'site', 'css'), { recursive: true });
    writeFileSync(join(root, 'site', 'index.html'), 'a'.repeat(1000));
    writeFileSync(join(root, 'site', 'css', 'app.css'), 'b'.repeat(500));
    mkdirSync(join(root, 'site', 'empty'));
    symlinkSync(join(root, 'site'), join(root, 'site', 'loop'));

    const seen: number[] = [];
    await fs.download('/site', join(local, 'site'), (p) => seen.push(p.done / p.total));
    expect(readFileSync(join(local, 'site', 'index.html'), 'utf8')).toHaveLength(1000);
    expect(readFileSync(join(local, 'site', 'css', 'app.css'), 'utf8')).toHaveLength(500);
    expect(existsSync(join(local, 'site', 'empty'))).toBe(true);
    expect(existsSync(join(local, 'site', 'loop'))).toBe(false);
    expect(seen.at(-1)).toBe(1);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));

    mkdirSync(join(root, 'dest'));
    const totals: number[] = [];
    expect(await fs.upload(join(local, 'site'), '/dest', (p) => totals.push(p.total))).toBe(
      '/dest/site',
    );
    expect(readFileSync(join(root, 'dest', 'site', 'css', 'app.css'), 'utf8')).toHaveLength(500);
    expect(existsSync(join(root, 'dest', 'site', 'empty'))).toBe(true);
    expect(new Set(totals)).toEqual(new Set([1500]));
  });

  it('uploads into a folder that already exists', async () => {
    mkdirSync(join(local, 'conf'));
    writeFileSync(join(local, 'conf', 'a.conf'), 'new');
    mkdirSync(join(root, 'conf'));
    writeFileSync(join(root, 'conf', 'keep.conf'), 'old');
    await fs.upload(join(local, 'conf'), '/');
    expect(readFileSync(join(root, 'conf', 'a.conf'), 'utf8')).toBe('new');
    expect(readFileSync(join(root, 'conf', 'keep.conf'), 'utf8')).toBe('old');
  });

  it('creates new empty files without overwriting existing ones', async () => {
    expect(await fs.createFile('/', 'notes.txt')).toBe('/notes.txt');
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('');
    writeFileSync(join(root, 'notes.txt'), 'keep me');
    await expect(fs.createFile('/', 'notes.txt')).rejects.toThrow('notes.txt already exists');
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('keep me');
    await expect(fs.createFile('/', '../x')).rejects.toThrow(/Invalid name/);
  });

  it('writes binary data unchanged', async () => {
    const data = Buffer.from([0, 255, 10, 13, 0, 1]);
    await fs.writeFile('/blob.bin', data);
    expect(readFileSync(join(root, 'blob.bin')).equals(data)).toBe(true);
  });

  it('creates, renames and deletes', async () => {
    await fs.mkdir('/', 'site');
    expect(statSync(join(root, 'site')).isDirectory()).toBe(true);
    writeFileSync(join(root, 'site', 'old.html'), 'x');
    await fs.rename('/site', 'old.html', 'index.html');
    expect(existsSync(join(root, 'site', 'index.html'))).toBe(true);
    await expect(fs.remove('/', { name: 'site', type: 'dir' })).rejects.toThrow(
      'Folder is not empty',
    );
    await fs.remove('/site', { name: 'index.html', type: 'file' });
    await fs.remove('/', { name: 'site', type: 'dir' });
    expect(existsSync(join(root, 'site'))).toBe(false);
  });

  it.each(['', '..', 'a/b', '../../etc/passwd', 'x\0y'])('rejects the name %j', async (name) => {
    await expect(fs.mkdir('/', name)).rejects.toThrow(/Invalid name/);
    await expect(fs.rename('/', 'a', name)).rejects.toThrow(/Invalid name/);
  });
});
