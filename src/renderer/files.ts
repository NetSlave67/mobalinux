// SFTP file browser shown beside an SSH terminal, plus the file editor tab.
import type { TransferProgress } from '../shared/api';
import { formatSize } from '../shared/format';
import type { RemoteEntry } from '../shared/types';
import { createCodeEditor } from './code-editor';
import { ask, errorText, guard, h, moba, showMenu, toast, type MenuItem } from './dom';
import { editorName, settings } from './settings';
import { addTab, setTabTitle } from './tabs';
import { icon, iconButton, type IconName } from './icons';

const join = (dir: string, name: string): string => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const parent = (dir: string): string => dir.replace(/\/[^/]+\/?$/, '') || '/';

const MIN_WIDTH = 180;
const prefs = {
  get collapsed(): boolean {
    return localStorage.getItem('files-collapsed') === '1';
  },
  set collapsed(v: boolean) {
    localStorage.setItem('files-collapsed', v ? '1' : '0');
  },
  get width(): number {
    return Number(localStorage.getItem('files-width')) || 280;
  },
  set width(v: number) {
    localStorage.setItem('files-width', String(Math.round(v)));
  },
};

function button(name: IconName, title: string, fn: () => void, size = 16): HTMLButtonElement {
  return iconButton(name, title, (e) => (e.stopPropagation(), fn()), size);
}

const panels = new Map<string, (p: TransferProgress) => void>();
moba.onSftpProgress((tabId, p) => panels.get(tabId)?.(p));
moba.onSftpSynced((_tabId, path, error) =>
  error ? toast(`Not uploaded ${path}: ${error}`, true) : toast(`Uploaded ${path}`),
);

export interface FilePanel {
  el: HTMLElement;
  /** Called when the SSH connection is up (again). */
  connect(tabId: string): Promise<void>;
  /** Called after the panel collapses, expands or is resized. */
  onLayout?: () => void;
}

export function createFilePanel(host: string): FilePanel {
  let tabId = '';
  let cwd = '';
  const path = h('input', { className: 'path', spellcheck: false, placeholder: 'Connecting…' });
  const list = h('div', { className: 'file-list', tabIndex: 0 });
  const progressLabel = h('span', { className: 'muted' });
  const progressBar = h('progress', { max: 1, value: 0 });
  const progress = h('div', { className: 'transfer', hidden: true }, progressLabel, progressBar);
  const grip = h('div', { className: 'grip', title: 'Drag to resize' });
  const expand = h(
    'button',
    { type: 'button', className: 'rail', title: 'Show files' },
    icon('forward', 14),
    h('span', { className: 'rail-label', textContent: 'Files' }),
  );

  const el = h(
    'section',
    { className: 'files' },
    expand,
    h(
      'div',
      { className: 'files-bar' },
      button('back', 'Hide files', () => setCollapsed(true)),
      button('up', 'Parent folder', () => void go(parent(cwd))),
      button('reload', 'Refresh', () => void go(cwd)),
      menuButton('plus', 'New file or folder', () => [
        { label: 'New file…', action: () => void newFile() },
        { label: 'New folder…', action: () => void newFolder() },
      ]),
      menuButton('upload', 'Upload (or drop files and folders here)', () => [
        { label: 'Upload files…', action: () => void upload() },
        { label: 'Upload folder…', action: () => void upload(undefined, true) },
      ]),
    ),
    path,
    list,
    progress,
    grip,
  );
  el.style.width = `${prefs.width}px`;

  const panel: FilePanel = { el, connect };

  function menuButton(name: IconName, title: string, items: () => MenuItem[]): HTMLButtonElement {
    const b = button(name, title, () => {
      const r = b.getBoundingClientRect();
      showMenu(r.left, r.bottom + 2, items());
    });
    return b;
  }

  /** Right-click on empty space in the list. */
  function folderMenu(): MenuItem[] {
    return [
      { label: 'New file…', action: () => void newFile() },
      { label: 'New folder…', action: () => void newFolder() },
      'separator',
      { label: 'Upload files…', action: () => void upload() },
      { label: 'Upload folder…', action: () => void upload(undefined, true) },
      'separator',
      { label: 'Refresh', action: () => void go(cwd) },
      { label: 'Copy folder path', action: () => void copy(cwd) },
    ];
  }

  /** Right-click on a file or folder. */
  function entryMenu(e: RemoteEntry): MenuItem[] {
    const full = join(cwd, e.name);
    if (e.type === 'dir') {
      return [
        { label: 'Open', action: () => void go(full) },
        { label: 'Download folder…', action: () => void download(full, true) },
        'separator',
        { label: 'Rename…', action: () => void rename(e) },
        { label: 'Delete', action: () => remove(e), danger: true, hint: 'empty only' },
        'separator',
        { label: 'Copy path', action: () => void copy(full) },
      ];
    }
    return [
      { label: 'Edit', action: () => void editFile(tabId, full, host), hint: 'built-in' },
      { label: 'Open in my editor', action: () => void external(full), hint: editorName() },
      { label: 'Download…', action: () => void download(full, false) },
      'separator',
      { label: 'Rename…', action: () => void rename(e) },
      { label: 'Delete', action: () => remove(e), danger: true },
      'separator',
      { label: 'Copy path', action: () => void copy(full) },
    ];
  }

  async function copy(text: string): Promise<void> {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${text}`);
  }

  list.oncontextmenu = (e) => {
    if (!tabId) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, folderMenu());
  };

  function setCollapsed(collapsed: boolean): void {
    el.classList.toggle('collapsed', collapsed);
    prefs.collapsed = collapsed;
    panel.onLayout?.();
  }
  expand.onclick = () => setCollapsed(false);
  setCollapsed(prefs.collapsed);

  grip.onpointerdown = (e) => {
    grip.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = el.getBoundingClientRect().width;
    const max = (el.parentElement?.getBoundingClientRect().width ?? 1000) * 0.7;
    grip.onpointermove = (m) => {
      const w = Math.min(max, Math.max(MIN_WIDTH, startW + m.clientX - startX));
      el.style.width = `${w}px`;
      panel.onLayout?.();
    };
    grip.onpointerup = () => {
      grip.onpointermove = null;
      prefs.width = el.getBoundingClientRect().width;
    };
  };

  function showProgress(p: TransferProgress): void {
    const done = p.done >= p.total;
    progress.hidden = done;
    if (done) return;
    progressBar.value = p.total ? p.done / p.total : 0;
    progressLabel.textContent = `${p.file} · ${formatSize(p.done)} / ${formatSize(p.total)}`;
  }

  async function go(dir: string): Promise<void> {
    if (!tabId) return;
    try {
      const entries = await moba.sftpList(tabId, dir);
      cwd = dir;
      path.value = dir;
      render(entries);
    } catch (err) {
      path.value = cwd;
      toast(errorText(err), true);
    }
  }

  function select(row: HTMLElement): void {
    for (const r of list.querySelectorAll('.selected')) r.classList.remove('selected');
    row.classList.add('selected');
    row.focus();
  }

  function render(entries: RemoteEntry[]): void {
    const rows = entries.map((e) => {
      const full = join(cwd, e.name);
      const dir = e.type === 'dir';
      const open = (): void =>
        void (dir
          ? go(full)
          : settings().doubleClick === 'external'
            ? external(full)
            : editFile(tabId, full, host));
      const more = button(
        'more',
        'More actions',
        () => {
          const r = more.getBoundingClientRect();
          select(row);
          showMenu(r.left, r.bottom + 2, entryMenu(e));
        },
        14,
      );
      const row = h(
        'div',
        { className: `file row ${e.type}`, tabIndex: 0, title: full, 'data-name': e.name },
        icon(dir ? 'folder' : e.link ? 'link' : 'file', 15, 'kind'),
        h('span', { className: 'name', textContent: e.name }),
        h('span', { className: 'size', textContent: dir ? '' : formatSize(e.size) }),
        h(
          'span',
          { className: 'actions' },
          button(
            'download',
            dir ? 'Download folder' : 'Download',
            () => void download(full, dir),
            14,
          ),
          more,
        ),
      );
      row.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        select(row);
        showMenu(ev.clientX, ev.clientY, entryMenu(e));
      };
      row.ondblclick = open;
      row.onkeydown = (ev) => ev.key === 'Enter' && open();
      return row;
    });
    list.replaceChildren(
      ...(rows.length ? rows : [h('p', { className: 'muted', textContent: 'Empty folder' })]),
    );
  }

  async function download(remote: string, dir: boolean): Promise<void> {
    await guard(async () => {
      const saved = await moba.sftpDownload(tabId, remote, dir);
      if (saved) toast(`Saved to ${saved}`);
    });
  }

  async function upload(paths?: string[], folders = false): Promise<void> {
    if (!tabId) return;
    await guard(async () => {
      const count = await moba.sftpUpload(tabId, cwd, paths, folders);
      if (count) toast(`Uploaded ${count} item(s) to ${cwd}`);
      await go(cwd);
    });
  }

  async function external(remote: string): Promise<void> {
    await guard(async () => {
      await moba.sftpOpenExternal(tabId, remote);
      toast(`Opened in ${editorName()}. Each save uploads ${remote}.`);
    });
  }

  async function newFile(): Promise<void> {
    const name = await ask('New file');
    if (!name) return;
    await guard(async () => {
      const created = await moba.sftpNewFile(tabId, cwd, name);
      await go(cwd);
      await editFile(tabId, created, host);
    });
  }

  async function newFolder(): Promise<void> {
    const name = await ask('New folder');
    if (name) void guard(async () => (await moba.sftpMkdir(tabId, cwd, name), await go(cwd)));
  }

  async function rename(e: RemoteEntry): Promise<void> {
    const name = await ask(`Rename ${e.name}`, e.name);
    if (name && name !== e.name) {
      void guard(async () => (await moba.sftpRename(tabId, cwd, e.name, name), await go(cwd)));
    }
  }

  function remove(e: RemoteEntry): void {
    if (!confirm(`Delete ${join(cwd, e.name)}${e.type === 'dir' ? ' (must be empty)' : ''}?`))
      return;
    void guard(async () => (await moba.sftpDelete(tabId, cwd, e), await go(cwd)));
  }

  path.onkeydown = (e) => e.key === 'Enter' && void go(path.value.trim() || '/');

  // Drop files or folders from the desktop to upload them into the current folder.
  el.ondragover = (e) => {
    if (!tabId || !e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    if (el.classList.contains('collapsed')) setCollapsed(false);
    el.classList.add('drop');
  };
  el.ondragleave = (e) => {
    if (!el.contains(e.relatedTarget as Node)) el.classList.remove('drop');
  };
  el.ondrop = (e) => {
    e.preventDefault();
    el.classList.remove('drop');
    const paths = [...(e.dataTransfer?.files ?? [])]
      .map((f) => moba.pathForFile(f))
      .filter(Boolean);
    if (paths.length) void upload(paths);
  };

  async function connect(id: string): Promise<void> {
    tabId = id;
    panels.set(id, showProgress);
    try {
      await go(cwd || (await moba.sftpHome(id)));
    } catch (err) {
      path.placeholder = 'SFTP unavailable';
      list.replaceChildren(h('p', { className: 'muted', textContent: errorText(err) }));
    }
  }

  return panel;
}

/** Opens a remote text file in an editor tab; Ctrl+S writes it back. */
export async function editFile(tabId: string, path: string, host: string): Promise<void> {
  let content: string;
  try {
    content = await moba.sftpRead(tabId, path);
  } catch (err) {
    return toast(errorText(err), true);
  }
  const name = path.split('/').pop()!;
  let saved = content;
  const host_ = h('div', { className: 'code' });
  const save = async (): Promise<void> => {
    const value = editor.value();
    try {
      await moba.sftpWrite(tabId, path, value);
      saved = value;
      setTabTitle(tab, name);
      toast(`Saved ${path}`);
    } catch (err) {
      toast(`Not saved: ${errorText(err)}`, true);
    }
  };
  const editor = createCodeEditor(host_, path, content, {
    save: () => void save(),
    change: () => setTabTitle(tab, editor.value() !== saved ? `● ${name}` : name),
  });
  const dirty = (): boolean => editor.value() !== saved;

  const saveButton = h('button', { type: 'button', textContent: 'Save', title: 'Save (Ctrl+S)' });
  saveButton.onclick = () => void save();
  const view = h(
    'div',
    { className: 'editor-view', 'data-path': path },
    h(
      'div',
      { className: 'web-bar' },
      h('span', { className: 'muted', textContent: `${host}:${path}` }),
      saveButton,
    ),
    host_,
  );
  const tab = addTab(name, view, {
    onShow: () => editor.focus(),
    canClose: () => !dirty() || confirm(`Discard unsaved changes to ${name}?`),
  });
  editor.focus();
}
