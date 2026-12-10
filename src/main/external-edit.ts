// "Open with system editor": the remote file is downloaded to a private temp folder,
// opened with the desktop's default app, and uploaded again every time it is saved.
import { watch, type FSWatcher } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { RemoteFs } from './sftp';

interface Edit {
  local: string;
  dir: string;
  watcher: FSWatcher;
  timer?: NodeJS.Timeout;
}

export interface ExternalEditEvents {
  uploaded(tabId: string, remotePath: string): void;
  failed(tabId: string, remotePath: string, message: string): void;
}

export class ExternalEdits {
  private edits = new Map<string, Edit>();

  constructor(
    /** Opens a local file in the default app; resolves to an error message or ''. */
    private readonly openPath: (path: string) => Promise<string>,
    private readonly events: ExternalEditEvents,
    private readonly debounceMs = 400,
    private readonly tmpRoot = tmpdir(),
  ) {}

  async edit(tabId: string, fs: () => Promise<RemoteFs>, remotePath: string): Promise<string> {
    const key = `${tabId}\0${remotePath}`;
    let edit = this.edits.get(key);
    if (!edit) {
      const dir = await mkdtemp(join(this.tmpRoot, 'mobalinux-edit-'));
      const name = posix.basename(remotePath);
      const local = join(dir, name);
      await (await fs()).download(remotePath, local);
      let last = await readFile(local);

      const sync = async (): Promise<void> => {
        const now = await readFile(local).catch(() => undefined);
        if (!now || now.equals(last)) return;
        try {
          await (await fs()).writeFile(remotePath, now);
          last = now;
          this.events.uploaded(tabId, remotePath);
        } catch (err) {
          this.events.failed(tabId, remotePath, (err as Error).message);
        }
      };
      // Watch the folder: many editors save by writing a new file and renaming it over.
      const watcher = watch(dir, (_event, file) => {
        if (file !== name) return;
        clearTimeout(created.timer);
        created.timer = setTimeout(() => void sync(), this.debounceMs);
      });
      const created: Edit = { local, dir, watcher };
      edit = created;
      this.edits.set(key, edit);
    }
    const error = await this.openPath(edit.local);
    if (error) throw new Error(`Could not open an editor: ${error}`);
    return edit.local;
  }

  /** Stops syncing and deletes the local copies for a tab (or all tabs). */
  async stop(tabId?: string): Promise<void> {
    for (const [key, edit] of this.edits) {
      if (tabId && !key.startsWith(`${tabId}\0`)) continue;
      clearTimeout(edit.timer);
      edit.watcher.close();
      this.edits.delete(key);
      await rm(edit.dir, { recursive: true, force: true });
    }
  }
}
