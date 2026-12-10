// File operations over the SFTP subsystem of an existing SSH connection.
import { lstatSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join as localJoin, posix } from 'node:path';
import type { Client, SFTPWrapper } from 'ssh2';
import type { RemoteEntry } from '../shared/types';

/** Files above this size open as a download instead of in the editor. */
export const MAX_EDIT_BYTES = 5 * 1024 * 1024;

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const SSH_FX_FAILURE = 4;

function call<T = void>(fn: (cb: (err?: Error | null, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) =>
    fn((err, value) => (err ? reject(err) : resolve(value as T))),
  );
}

export function openSftp(client: Client): Promise<SFTPWrapper> {
  return call((cb) => client.sftp(cb));
}

export function kind(mode: number): RemoteEntry['type'] {
  const t = mode & S_IFMT;
  return t === S_IFDIR ? 'dir' : t === S_IFLNK ? 'link' : 'file';
}

export function sortEntries(entries: RemoteEntry[]): RemoteEntry[] {
  return entries.sort((a, b) => {
    const dirA = a.type === 'dir' ? 0 : 1;
    const dirB = b.type === 'dir' ? 0 : 1;
    return dirA - dirB || a.name.localeCompare(b.name, undefined, { numeric: true });
  });
}

/** Rejects names that would escape the current folder or be invalid on the server. */
export function checkName(name: string): string {
  const n = name.trim();
  if (!n || n === '.' || n === '..' || n.includes('/') || n.includes('\0')) {
    throw new Error(`Invalid name: ${JSON.stringify(name)}`);
  }
  return n;
}

export interface Progress {
  /** File currently being transferred. */
  file: string;
  done: number;
  total: number;
}

export type OnProgress = (p: Progress) => void;

interface Job {
  from: string;
  to: string;
  size: number;
}

export class RemoteFs {
  constructor(private readonly sftp: SFTPWrapper) {}

  home(): Promise<string> {
    return call((cb) => this.sftp.realpath('.', cb));
  }

  async list(dir: string): Promise<RemoteEntry[]> {
    const raw = await call<Parameters<Parameters<SFTPWrapper['readdir']>[1]>[1]>((cb) =>
      this.sftp.readdir(dir, cb),
    );
    const entries = await Promise.all(
      raw
        .filter((e) => e.filename !== '.' && e.filename !== '..')
        .map(async (e): Promise<RemoteEntry> => {
          let type = kind(e.attrs.mode);
          const link = type === 'link';
          // Symlinks to folders should open like folders.
          if (link) {
            const target = await call<{ mode: number }>((cb) =>
              this.sftp.stat(posix.join(dir, e.filename), cb),
            ).catch(() => undefined);
            if (target && kind(target.mode) === 'dir') type = 'dir';
          }
          return {
            name: e.filename,
            type,
            ...(link && { link }),
            size: e.attrs.size,
            mtime: e.attrs.mtime,
            mode: e.attrs.mode & 0o7777,
          };
        }),
    );
    return sortEntries(entries);
  }

  async readText(path: string): Promise<string> {
    const st = await call<{ size: number; mode: number }>((cb) => this.sftp.stat(path, cb));
    if (kind(st.mode) === 'dir') throw new Error('Cannot edit a folder');
    if (st.size > MAX_EDIT_BYTES) throw new Error('File is too large to edit; download it instead');
    const buf = await call<Buffer>((cb) => this.sftp.readFile(path, cb));
    if (buf.includes(0)) throw new Error('This looks like a binary file; download it instead');
    return buf.toString('utf8');
  }

  /** Overwrites in place so the file keeps its owner and permissions. */
  writeText(path: string, content: string): Promise<void> {
    return call((cb) => this.sftp.writeFile(path, content, cb));
  }

  /** Overwrites in place, keeping owner and permissions. */
  writeFile(path: string, data: Buffer): Promise<void> {
    return call((cb) => this.sftp.writeFile(path, data, cb));
  }

  private stat(path: string): Promise<{ mode: number; size: number }> {
    return call((cb) => this.sftp.stat(path, cb));
  }

  private async ensureRemoteDir(path: string): Promise<void> {
    try {
      await call((cb) => this.sftp.mkdir(path, cb));
    } catch (err) {
      const st = await this.stat(path).catch(() => undefined);
      if (!st || kind(st.mode) !== 'dir') throw err;
    }
  }

  private async run(
    jobs: Job[],
    copy: (job: Job, step: (n: number) => void) => Promise<void>,
    onProgress?: OnProgress,
  ) {
    const total = jobs.reduce((n, j) => n + j.size, 0);
    let finished = 0;
    for (const job of jobs) {
      const name = posix.basename(job.from);
      onProgress?.({ file: name, done: finished, total });
      await copy(job, (n) => onProgress?.({ file: name, done: finished + n, total }));
      finished += job.size;
    }
    onProgress?.({ file: '', done: total, total });
  }

  /** Downloads a file, or a folder with everything in it, to `local`. */
  async download(remote: string, local: string, onProgress?: OnProgress): Promise<void> {
    const jobs: Job[] = [];
    const walk = async (from: string, to: string, mode: number, size: number): Promise<void> => {
      if (kind(mode) !== 'dir') return void jobs.push({ from, to, size });
      mkdirSync(to, { recursive: true });
      for (const e of await this.list(from)) {
        if (e.link && e.type === 'dir') continue; // don't follow folder links (loops)
        const st = e.type === 'dir' ? { mode: S_IFDIR, size: 0 } : { mode: 0, size: e.size };
        await walk(posix.join(from, e.name), localJoin(to, e.name), st.mode, st.size);
      }
    };
    const st = await this.stat(remote);
    await walk(remote, local, st.mode, st.size);
    await this.run(
      jobs,
      (job, step) =>
        call((cb) => this.sftp.fastGet(job.from, job.to, { step: (n) => step(n) }, cb)),
      onProgress,
    );
  }

  /** Uploads a local file or folder into `remoteDir`; returns the remote path. */
  async upload(local: string, remoteDir: string, onProgress?: OnProgress): Promise<string> {
    const dest = posix.join(remoteDir, checkName(basename(local)));
    const jobs: Job[] = [];
    const dirs: string[] = [];
    const walk = (from: string, to: string): void => {
      const st = lstatSync(from);
      if (st.isSymbolicLink()) return; // skip links, like `scp -r` without -L
      if (st.isDirectory()) {
        dirs.push(to);
        for (const name of readdirSync(from)) walk(localJoin(from, name), posix.join(to, name));
      } else if (st.isFile()) jobs.push({ from, to, size: st.size });
    };
    if (lstatSync(local).isSymbolicLink()) {
      jobs.push({ from: local, to: dest, size: statSync(local).size });
    } else walk(local, dest);
    for (const d of dirs) await this.ensureRemoteDir(d);
    await this.run(
      jobs,
      (job, step) =>
        call((cb) => this.sftp.fastPut(job.from, job.to, { step: (n) => step(n) }, cb)),
      onProgress,
    );
    return dest;
  }

  /** Creates an empty file; fails if one already exists. Returns its path. */
  async createFile(dir: string, name: string): Promise<string> {
    const path = posix.join(dir, checkName(name));
    const handle = await call<Buffer>((cb) => this.sftp.open(path, 'wx', cb)).catch((err) => {
      throw (err as { code?: number }).code === SSH_FX_FAILURE
        ? new Error(`${name} already exists`)
        : err;
    });
    await call((cb) => this.sftp.close(handle, cb));
    return path;
  }

  mkdir(dir: string, name: string): Promise<void> {
    return call((cb) => this.sftp.mkdir(posix.join(dir, checkName(name)), cb));
  }

  rename(dir: string, from: string, to: string): Promise<void> {
    return call((cb) =>
      this.sftp.rename(posix.join(dir, checkName(from)), posix.join(dir, checkName(to)), cb),
    );
  }

  /** Folders must be empty: recursive deletes over a remote link are too easy to regret. */
  async remove(dir: string, entry: Pick<RemoteEntry, 'name' | 'type' | 'link'>): Promise<void> {
    const path = posix.join(dir, checkName(entry.name));
    if (entry.type === 'dir' && !entry.link) {
      await call((cb) => this.sftp.rmdir(path, cb)).catch((err: Error & { code?: number }) => {
        // SFTP v3 has no "not empty" status; servers answer with a generic failure.
        throw err.code === SSH_FX_FAILURE ? new Error('Folder is not empty') : err;
      });
    } else {
      await call((cb) => this.sftp.unlink(path, cb));
    }
  }
}
