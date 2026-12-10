// Minimal SFTP server over the ssh2 protocol, serving a local folder as "/".
import fs from 'node:fs';
import { posix, resolve } from 'node:path';
import ssh2 from 'ssh2';
import type { SFTPWrapper } from 'ssh2';

const { STATUS_CODE, flagsToString } = ssh2.utils.sftp;

const attrs = (st: fs.Stats) => ({
  mode: st.mode,
  uid: st.uid,
  gid: st.gid,
  size: st.size,
  atime: Math.floor(st.atimeMs / 1000),
  mtime: Math.floor(st.mtimeMs / 1000),
});

export function serveSftp(sftp: SFTPWrapper, root: string): void {
  const local = (p: string): string => resolve(root, `.${posix.normalize(`/${p}`)}`);
  const handles = new Map<number, { fd?: number; entries?: string[]; dir?: string }>();
  let next = 0;
  const handle = (reqid: number, value: { fd?: number; entries?: string[]; dir?: string }) => {
    const id = next++;
    handles.set(id, value);
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(id);
    sftp.handle(reqid, buf);
  };
  const get = (buf: Buffer) => handles.get(buf.readUInt32BE(0));
  const fail = (reqid: number, err: unknown) => {
    const code = (err as NodeJS.ErrnoException).code;
    sftp.status(
      reqid,
      code === 'ENOENT'
        ? STATUS_CODE.NO_SUCH_FILE
        : code === 'EACCES'
          ? STATUS_CODE.PERMISSION_DENIED
          : STATUS_CODE.FAILURE,
    ); // no message, like OpenSSH: the client shows the standard text
  };
  const run = (reqid: number, fn: () => void) => {
    try {
      fn();
    } catch (err) {
      fail(reqid, err);
    }
  };
  const ok = (reqid: number) => sftp.status(reqid, STATUS_CODE.OK);

  sftp
    .on('REALPATH', (reqid, p) => {
      const path = posix.normalize(`/${p === '.' ? '' : p}`);
      sftp.name(reqid, [{ filename: path, longname: path, attrs: {} as never }]);
    })
    .on('OPEN', (reqid, p, flags) =>
      run(reqid, () => handle(reqid, { fd: fs.openSync(local(p), flagsToString(flags)!) })),
    )
    .on('READ', (reqid, h, offset, length) =>
      run(reqid, () => {
        const buf = Buffer.alloc(length);
        const n = fs.readSync(get(h)!.fd!, buf, 0, length, offset);
        if (n === 0) sftp.status(reqid, STATUS_CODE.EOF);
        else sftp.data(reqid, buf.subarray(0, n));
      }),
    )
    .on('WRITE', (reqid, h, offset, data) =>
      run(reqid, () => (fs.writeSync(get(h)!.fd!, data, 0, data.length, offset), ok(reqid))),
    )
    .on('FSTAT', (reqid, h) =>
      run(reqid, () => sftp.attrs(reqid, attrs(fs.fstatSync(get(h)!.fd!)))),
    )
    .on('FSETSTAT', (reqid) => ok(reqid))
    .on('SETSTAT', (reqid) => ok(reqid))
    .on('CLOSE', (reqid, h) =>
      run(reqid, () => {
        const entry = get(h);
        if (entry?.fd !== undefined) fs.closeSync(entry.fd);
        handles.delete(h.readUInt32BE(0));
        ok(reqid);
      }),
    )
    .on('OPENDIR', (reqid, p) =>
      run(reqid, () => handle(reqid, { dir: local(p), entries: fs.readdirSync(local(p)) })),
    )
    .on('READDIR', (reqid, h) =>
      run(reqid, () => {
        const entry = get(h)!;
        if (!entry.entries?.length) return sftp.status(reqid, STATUS_CODE.EOF);
        const names = entry.entries.splice(0).map((filename) => ({
          filename,
          longname: filename,
          attrs: attrs(fs.lstatSync(resolve(entry.dir!, filename))),
        }));
        sftp.name(reqid, names);
      }),
    )
    .on('STAT', (reqid, p) => run(reqid, () => sftp.attrs(reqid, attrs(fs.statSync(local(p))))))
    .on('LSTAT', (reqid, p) => run(reqid, () => sftp.attrs(reqid, attrs(fs.lstatSync(local(p))))))
    .on('MKDIR', (reqid, p) => run(reqid, () => (fs.mkdirSync(local(p)), ok(reqid))))
    .on('RMDIR', (reqid, p) => run(reqid, () => (fs.rmdirSync(local(p)), ok(reqid))))
    .on('REMOVE', (reqid, p) => run(reqid, () => (fs.unlinkSync(local(p)), ok(reqid))))
    .on('RENAME', (reqid, from, to) =>
      run(reqid, () => (fs.renameSync(local(from), local(to)), ok(reqid))),
    );
}
