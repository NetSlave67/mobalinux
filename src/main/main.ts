import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  session as electronSession,
  type ContextMenuParams,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { shell as desktop } from 'electron';
import type { Progress, RemoteFs } from './sftp';
import { SshTabs } from './ssh-tabs';
import { ExternalEdits } from './external-edit';
import { Log } from './log';
import { TelnetConnection } from './telnet';
import { LocalShell, shellEnv, userShell } from './local-shell';
import { NsShell } from './vpn/ns-shell';
import { detectEditors, launchEditor } from './editors';
import { installedMonoFonts } from './fonts';
import { which } from './vpn/process';
import { vpnSecretId, type Settings, type VpnProfile, type VpnSecret } from '../shared/types';

import { findFreerdp, launchRdp, rdpArgs } from './rdp';
import { bundle, install, installPlan, missingError, PACKAGES, type Feature } from './packages';
import { Store } from './store';
import { Secrets } from './secrets';
import { Vault } from './vault';
import { Credentials } from './credentials';
import { WrongPassword } from './sealed';
import { isEncrypted, readExport, writeExport, type Bundle } from './transfer';
import { readFile, writeFile } from 'node:fs/promises';
import { validateSession, validateVpn } from '../shared/validate';
import { VpnManager } from './vpn/manager';
import { createWireguardLauncher } from './vpn/wireguard';
import { createOpenvpnLauncher, openvpnMissing } from './vpn/openvpn';
import { createL2tpLauncher, l2tpMissing } from './vpn/l2tp';

if (process.env.MOBALINUX_DATA_DIR) app.setPath('userData', process.env.MOBALINUX_DATA_DIR);

// Chromium refuses some ports to stop web pages attacking other services. Device admin
// pages do run on a few of them (10080 especially), so allow the unprivileged ones.
app.commandLine.appendSwitch(
  'explicitly-allowed-ports',
  '1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,6566,6665,6666,6667,6668,6669,6679,6697,10080',
);

const DIRECT = 'persist:direct';
/** Unroutable proxy: a VPN partition whose tunnel is down fails closed instead of going direct. */
const BLACKHOLE = 'socks5://127.0.0.1:9';
const vpnPartition = (vpnId: string): string => `persist:vpn-${vpnId}`;

const secrets = new Secrets(process.env.MOBALINUX_SECRET_TOOL);
const vault = new Vault(join(app.getPath('userData'), 'vault.json'), (retry) =>
  askUser<string>({ kind: 'unlock', retry }),
);
const credentials = new Credentials(secrets, vault);

const binDirs = [join(process.resourcesPath, 'bin'), join(app.getAppPath(), 'vendor/bin')];
const socksScript = join(__dirname, 'socks-server.cjs').replace('app.asar', 'app.asar.unpacked');
/** node-pty, for terminals inside a VPN (loaded there by the SOCKS relay, outside the asar). */
const ptyDir = ((): string | undefined => {
  try {
    const pkg = createRequire(__filename).resolve('node-pty/package.json');
    return dirname(pkg).replace('app.asar', 'app.asar.unpacked');
  } catch {
    return undefined;
  }
})();
const vpn = new VpnManager({
  wireguard: createWireguardLauncher(binDirs),
  openvpn: createOpenvpnLauncher({ nodePath: process.execPath, socksScript, binDirs, ptyDir }),
  l2tp: createL2tpLauncher({
    nodePath: process.execPath,
    socksScript,
    ptyDir,
    secret: (id) => credentials.get(id),
    log: (message) => log.write('vpn', message),
  }),
});

let store: Store;
let win: BrowserWindow | undefined;
let log: Log;
let sshTabs: SshTabs;

/** Opens a local file in the editor chosen in settings, or the desktop default. */
async function openInEditor(path: string): Promise<string> {
  const command = store.settings().editorCommand;
  if (!command) return desktop.openPath(path);
  try {
    await launchEditor(command, path);
    return '';
  } catch (err) {
    return (err as Error).message;
  }
}

/** Questions for the user, answered by the window (certificates, website logins). */
const pendingPrompts = new Map<number, (answer: unknown) => void>();
let promptSeq = 0;
function askUser<T>(request: Record<string, unknown>): Promise<T | undefined> {
  if (!win || win.isDestroyed()) return Promise.resolve(undefined);
  const id = ++promptSeq;
  return new Promise((resolve) => {
    pendingPrompts.set(id, (a) => resolve(a as T | undefined));
    send('prompt', id, request);
  });
}

/** Terminals that aren't SSH: Telnet connections and local shells. */
interface Stream {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}
const telnets = new Map<string, Stream>();

const externalEdits = new ExternalEdits(openInEditor, {
  uploaded: (tabId, path) => send('sftp:synced', tabId, path),
  failed: (tabId, path, message) => send('sftp:synced', tabId, path, message),
});

/** Progress events, at most ~10 per second per tab. */
function progressReporter(tabId: string): (p: Progress) => void {
  let last = 0;
  return (p) => {
    const now = Date.now();
    if (p.done < p.total && now - last < 100) return;
    last = now;
    send('sftp:progress', tabId, p);
  };
}

const partitions = new Set<string>([DIRECT]);

async function savedPassword(sessionId: string): Promise<string | undefined> {
  return store.hasPassword(sessionId) ? credentials.get(sessionId) : undefined;
}

async function proxyPortFor(sessionId: string): Promise<number | undefined> {
  const profile = store.vpnFor(sessionId);
  return profile ? vpn.up(profile) : undefined;
}

function send(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function registerIpc(): void {
  const handle = (channel: string, fn: (...args: never[]) => unknown): void => {
    ipcMain.handle(channel, (_e, ...args) => fn(...(args as never[])));
  };

  handle('config:get', () => store.config());
  handle('group:save', (g: Parameters<Store['saveGroup']>[0]) => store.saveGroup(g));
  handle('group:delete', (id: string) => store.deleteGroup(id));
  /** password: undefined keeps the saved one, null removes it. */
  handle('session:save', async (input: Parameters<Store['saveSession']>[0], pw?: string | null) => {
    validateSession(input);
    const id = input.id ?? randomUUID();
    // Keyring first: if it fails, nothing is saved and the form can simply be resubmitted.
    if (pw) await credentials.set(id, input.name, pw);
    if (pw === null) await credentials.delete(id);
    const saved = store.saveSession({ ...input, id });
    if (pw !== undefined) store.setHasPassword(id, pw !== null);
    return saved;
  });
  handle('session:delete', async (id: string) => {
    if (store.hasPassword(id)) await credentials.delete(id);
    store.deleteSession(id);
  });
  handle('session:deleteMany', async (ids: string[]) => {
    if (!Array.isArray(ids)) throw new Error('Expected a list of sessions');
    // Remove saved passwords first; a keyring hiccup should not leave orphaned secrets.
    for (const id of ids) if (store.hasPassword(id)) await credentials.delete(id);
    store.deleteSessions(ids);
  });
  /** L2TP secrets: undefined keeps the saved one, null removes it. */
  handle(
    'vpn:save',
    async (
      v: Parameters<Store['saveVpn']>[0],
      secrets?: Partial<Record<VpnSecret, string | null>>,
    ) => {
      validateVpn({ ...v, server: v.server?.trim() });
      const id = v.id ?? randomUUID();
      if (v.kind === 'l2tp') {
        const has = (which: VpnSecret): boolean =>
          secrets?.[which] === undefined
            ? store.passwordIds().includes(vpnSecretId(id, which))
            : !!secrets[which];
        if (!has('password')) throw new Error('A password is required');
        if (v.ipsec && !has('psk')) throw new Error('A pre-shared key is required for L2TP/IPsec');
      }
      const all: Partial<Record<VpnSecret, string | null>> =
        v.kind === 'l2tp' ? { ...secrets } : { password: null, psk: null };
      if (v.kind === 'l2tp' && !v.ipsec) all.psk = null;
      for (const which of ['password', 'psk'] as const) {
        const value = all[which];
        const key = vpnSecretId(id, which);
        if (value) await credentials.set(key, `${v.name} (VPN ${which})`, value);
        else if (value === null && store.passwordIds().includes(key)) await credentials.delete(key);
        if (value !== undefined) store.setHasPassword(key, !!value);
      }
      return store.saveVpn({ ...v, id });
    },
  );
  /** Right after saving: what this computer still lacks to connect it, if anything. */
  handle('vpn:check', (id: string) => {
    const v = store.vpn(id);
    const missing =
      v.kind === 'l2tp'
        ? l2tpMissing(v)
        : v.kind === 'openvpn'
          ? openvpnMissing(binDirs)
          : undefined;
    return missing?.message;
  });
  handle('vpn:delete', async (id: string) => {
    await vpn.down(id);
    for (const which of ['password', 'psk'] as const) {
      const key = vpnSecretId(id, which);
      if (store.passwordIds().includes(key)) await credentials.delete(key);
    }
    store.deleteVpn(id);
  });
  handle('file:pick', async (title: string) => {
    const res = await dialog.showOpenDialog(win!, {
      title,
      properties: ['openFile', 'showHiddenFiles'],
    });
    return res.canceled ? undefined : res.filePaths[0];
  });

  handle('vpn:status', () => vpn.status());
  handle('vpn:up', async (id: string) => void (await vpn.up(store.vpn(id))));
  handle('vpn:down', (id: string) => vpn.down(id));

  handle(
    'ssh:open',
    (sessionId: string, cols: number, rows: number, password?: string, tabId?: string) =>
      sshTabs.open(sessionId, { cols, rows }, password, tabId),
  );
  handle(
    'telnet:open',
    async (sessionId: string, cols: number, rows: number, tabId: string = randomUUID()) => {
      if (telnets.has(tabId)) throw new Error('This tab is already connected');
      const session = store.session(sessionId);
      const label = `${session.name} (${session.host}:${session.port ?? 23})`;
      log.write('telnet', `${label}: connecting`);
      try {
        const conn = await TelnetConnection.open(
          session,
          {
            password: await savedPassword(sessionId),
            proxyPort: await proxyPortFor(sessionId),
            size: { cols, rows },
          },
          {
            data: (text) => send('ssh:data', tabId, text),
            close: (reason) => {
              telnets.delete(tabId);
              log.write('telnet', `${label}: closed: ${reason}`);
              send('ssh:exit', tabId, reason);
            },
          },
        );
        telnets.set(tabId, conn);
        log.write('telnet', `${label}: connected`);
        return tabId;
      } catch (err) {
        log.write('telnet', `${label}: failed: ${(err as Error).message}`);
        throw err;
      }
    },
  );
  /** vpnId: a shell inside that VPN (brought up first), not on this computer's network. */
  handle(
    'local:open',
    async (cols: number, rows: number, tabId: string = randomUUID(), vpnId?: string) => {
      if (telnets.has(tabId)) throw new Error('This tab is already open');
      const events = {
        data: (text: string) => send('ssh:data', tabId, text),
        close: (reason: string) => {
          telnets.delete(tabId);
          send('ssh:exit', tabId, reason);
        },
      };
      if (!vpnId) {
        telnets.set(tabId, LocalShell.open({ cols, rows }, events));
        return tabId;
      }
      const profile = store.vpn(vpnId);
      if (profile.kind === 'wireguard') {
        throw new Error('WireGuard VPNs have no terminal: use a browser tab or a session.');
      }
      await vpn.up(profile);
      const socket = vpn.shellSocket(vpnId);
      if (!socket) throw new Error(`${profile.name} has no terminal`);
      const env = shellEnv(process.env);
      // The desktop's sockets are not reachable from inside (another network, another /run).
      for (const k of ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'SSH_AUTH_SOCK'])
        delete env[k];
      env.MOBALINUX_VPN = profile.name;
      const shell = NsShell.open(
        socket,
        { cols, rows, shell: userShell(), cwd: homedir(), env },
        profile.name,
        events,
      );
      telnets.set(tabId, shell);
      return tabId;
    },
  );
  ipcMain.on('ssh:stats', (_e, id: string, on: boolean) =>
    on ? sshTabs.startStats(id) : sshTabs.stopStats(id),
  );
  // Terminal channels are shared by SSH, Telnet and local tabs.
  ipcMain.on('ssh:write', (_e, id: string, data: string) =>
    telnets.has(id) ? telnets.get(id)!.write(data) : sshTabs.write(id, data),
  );
  ipcMain.on('ssh:resize', (_e, id: string, cols: number, rows: number) =>
    telnets.has(id) ? telnets.get(id)!.resize(cols, rows) : sshTabs.resize(id, cols, rows),
  );
  ipcMain.on('ssh:close', (_e, id: string) => {
    telnets.get(id)?.close();
    telnets.delete(id);
    sshTabs.close(id);
    void externalEdits.stop(id);
  });

  handle('settings:get', () => store.settings());
  handle('settings:save', (patch: Partial<Settings>) => store.saveSettings(patch));
  handle('editors:list', () => detectEditors((cmd) => !!which(cmd)));
  handle('fonts:list', () => installedMonoFonts());
  registerPasswordIpc(handle);
  handle('prompt:answer', (id: number, answer: unknown) => {
    pendingPrompts.get(id)?.(answer);
    pendingPrompts.delete(id);
  });

  const remoteFs = (tabId: string): Promise<RemoteFs> => sshTabs.fs(tabId);
  handle('sftp:home', async (tabId: string) => (await remoteFs(tabId)).home());
  handle('sftp:list', async (tabId: string, dir: string) => (await remoteFs(tabId)).list(dir));
  handle('sftp:read', async (tabId: string, path: string) =>
    (await remoteFs(tabId)).readText(path),
  );
  handle('sftp:write', async (tabId: string, path: string, content: string) =>
    (await remoteFs(tabId)).writeText(path, content),
  );
  handle('sftp:newFile', async (tabId: string, dir: string, name: string) =>
    (await remoteFs(tabId)).createFile(dir, name),
  );
  handle('sftp:mkdir', async (tabId: string, dir: string, name: string) =>
    (await remoteFs(tabId)).mkdir(dir, name),
  );
  handle('sftp:rename', async (tabId: string, dir: string, from: string, to: string) =>
    (await remoteFs(tabId)).rename(dir, from, to),
  );
  handle(
    'sftp:delete',
    async (tabId: string, dir: string, entry: Parameters<RemoteFs['remove']>[1]) =>
      (await remoteFs(tabId)).remove(dir, entry),
  );
  /** isDir: ask for a target folder instead of a file name. */
  handle('sftp:download', async (tabId: string, remotePath: string, isDir = false) => {
    const fs = await remoteFs(tabId);
    const downloads = app.getPath('downloads') || homedir();
    let target: string | undefined;
    if (isDir) {
      const res = await dialog.showOpenDialog(win!, {
        title: `Download ${basename(remotePath)} into…`,
        defaultPath: downloads,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (!res.canceled && res.filePaths[0]) target = join(res.filePaths[0], basename(remotePath));
    } else {
      const res = await dialog.showSaveDialog(win!, {
        defaultPath: join(downloads, basename(remotePath)),
      });
      if (!res.canceled) target = res.filePath;
    }
    if (!target) return undefined;
    await fs.download(remotePath, target, progressReporter(tabId));
    return target;
  });
  /** localPaths: files or folders dropped on the panel; omitted opens a picker. */
  handle(
    'sftp:upload',
    async (tabId: string, dir: string, localPaths?: string[], folders = false) => {
      const fs = await remoteFs(tabId);
      let paths = localPaths;
      if (!paths) {
        const res = await dialog.showOpenDialog(win!, {
          title: `Upload ${folders ? 'folders' : 'files'} to ${dir}`,
          properties: [
            folders ? 'openDirectory' : 'openFile',
            'multiSelections',
            'showHiddenFiles',
          ],
        });
        if (res.canceled) return 0;
        paths = res.filePaths;
      }
      for (const p of paths) await fs.upload(p, dir, progressReporter(tabId));
      return paths.length;
    },
  );
  handle('sftp:openExternal', (tabId: string, remotePath: string) =>
    externalEdits.edit(tabId, () => remoteFs(tabId), remotePath),
  );

  const feature = (f: string): Feature => {
    if (!Object.hasOwn(PACKAGES, f)) throw new Error('Unknown feature');
    return f as Feature;
  };
  handle('packages:plan', (f: string) => installPlan(bundle(feature(f))));
  handle('packages:install', async (f: string) => {
    const features = bundle(feature(f));
    log.write('install', `installing packages for ${features.join(', ')}`);
    try {
      await install(features, { log: (line) => log.write('install', line) });
    } catch (err) {
      log.write('install', `failed: ${(err as Error).message}`);
      throw err;
    }
    log.write('install', 'done');
  });

  handle('rdp:open', async (sessionId: string) => {
    const bin = findFreerdp();
    if (!bin) throw missingError('rdp', 'FreeRDP 3 is not installed.');
    const s = store.session(sessionId);
    const child = launchRdp(
      bin,
      rdpArgs(s, {
        password: await savedPassword(sessionId),
        proxyPort: await proxyPortFor(sessionId),
      }),
    );
    let err = '';
    child.stderr?.on('data', (d) => (err += d));
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 1500);
      child.once('exit', (code) => {
        clearTimeout(t);
        if (code) reject(new Error(`FreeRDP exited (${code}): ${err.trim().split('\n').pop()}`));
        else resolve();
      });
    });
  });

  /** A browser tab without a saved session: direct, or through a VPN. */
  handle('web:blank', async (vpnId?: string) => ({
    partition: vpnId ? await vpnWeb(store.vpn(vpnId)) : DIRECT,
    url: 'about:blank',
  }));
  // Through the main process: works the same on X11 and Wayland, and needs no permission.
  handle('clipboard:read', () => clipboard.readText());
  handle('clipboard:write', (text: string) => clipboard.writeText(String(text)));

  handle('web:open', async (sessionId: string) => {
    const s = store.session(sessionId);
    const profile = store.vpnFor(sessionId);
    return { partition: profile ? await vpnWeb(profile) : DIRECT, url: s.url };
  });
}

/** Brings the VPN up and returns the browser partition that goes through it. */
async function vpnWeb(profile: VpnProfile): Promise<string> {
  const port = await vpn.up(profile);
  const partition = vpnPartition(profile.id);
  await electronSession
    .fromPartition(partition)
    .setProxy({ proxyRules: `socks5://127.0.0.1:${port}` });
  partitions.add(partition);
  return partition;
}

vpn.on('status', (status) => {
  send('vpn:status', status);
  if (status.state !== 'up') {
    void electronSession.fromPartition(vpnPartition(status.id)).setProxy({ proxyRules: BLACKHOLE });
  }
});

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 760,
    minHeight: 480,
    title: 'MobaLinux',
    backgroundColor: '#15171c',
    autoHideMenuBar: true,
    show: !process.env.MOBALINUX_HIDDEN,
    webPreferences: {
      preload: join(__dirname, '../preload/preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });
  win.loadFile(join(__dirname, '../renderer/index.html'));
}

// Devices on a LAN almost always use self-signed certificates. Ask once per certificate,
// like a browser would, and remember the answer; a changed certificate asks again.
const certQuestions = new Map<string, Promise<boolean>>();
app.on('certificate-error', (event, contents, url, error, cert, callback) => {
  if (contents.getType() !== 'webview') return callback(false);
  event.preventDefault();
  const u = new URL(url);
  const hostPort = `${u.hostname}:${u.port || 443}`;
  const known = store.trustedCert(hostPort);
  if (known === cert.fingerprint) return callback(true);
  const key = `${hostPort} ${cert.fingerprint}`;
  let question = certQuestions.get(key);
  if (!question) {
    question = askUser<boolean>({
      kind: 'cert',
      host: hostPort,
      error,
      subject: cert.subjectName,
      issuer: cert.issuerName,
      validUntil: cert.validExpiry * 1000,
      fingerprint: cert.fingerprint,
      changed: known !== undefined,
    }).then((yes) => {
      certQuestions.delete(key);
      if (yes) store.trustCert(hostPort, cert.fingerprint);
      return !!yes;
    });
    certQuestions.set(key, question);
  }
  void question.then(callback);
});

// HTTP basic/digest logins (common on switches, printers, cameras).
app.on('login', (event, contents, _details, authInfo, callback) => {
  if (!contents || contents.getType() !== 'webview' || authInfo.isProxy) return;
  event.preventDefault();
  void askUser<{ username: string; password: string }>({
    kind: 'login',
    host: `${authInfo.host}:${authInfo.port}`,
    realm: authInfo.realm,
  }).then((a) => (a ? callback(a.username, a.password) : callback()));
});

/**
 * Right-click menu for text fields, the file editor, selected text and web pages. The
 * terminal and the session tree show their own menus (they cancel the event).
 */
function contextMenu(contents: WebContents, p: ContextMenuParams): void {
  const items: MenuItemConstructorOptions[] = [];
  const web = contents.getType() === 'webview';
  if (p.linkURL && web) {
    items.push(
      { label: 'Open link', click: () => void contents.loadURL(p.linkURL) },
      { label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) },
      { type: 'separator' },
    );
  }
  if (p.isEditable) {
    items.push(
      { role: 'undo', enabled: p.editFlags.canUndo },
      { role: 'redo', enabled: p.editFlags.canRedo },
      { type: 'separator' },
      { role: 'cut', enabled: p.editFlags.canCut },
      { role: 'copy', enabled: p.editFlags.canCopy },
      { role: 'paste', enabled: p.editFlags.canPaste },
      { type: 'separator' },
      { role: 'selectAll' },
    );
  } else if (p.selectionText.trim()) {
    items.push({ role: 'copy' }, { role: 'selectAll' });
  } else if (web) {
    items.push(
      {
        label: 'Back',
        enabled: contents.navigationHistory.canGoBack(),
        click: () => contents.navigationHistory.goBack(),
      },
      {
        label: 'Forward',
        enabled: contents.navigationHistory.canGoForward(),
        click: () => contents.navigationHistory.goForward(),
      },
      { label: 'Reload', click: () => contents.reload() },
      { type: 'separator' },
      { role: 'selectAll' },
    );
  }
  if (items.at(-1)?.type === 'separator') items.pop();
  if (items.length) Menu.buildFromTemplate(items).popup();
}

app.on('web-contents-created', (_e, contents) => {
  contents.on('context-menu', (_ev, params) => contextMenu(contents, params));
  contents.on('will-attach-webview', (event, prefs, params) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    if (!partitions.has(params.partition)) event.preventDefault();
  });
  if (contents.getType() === 'webview') {
    // A web page has its own keyboard focus: pass the app's shortcuts on.
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.control || !input.shift || input.alt) return;
      const shortcut = { t: 'terminal', b: 'browser' }[input.key.toLowerCase()];
      if (!shortcut) return;
      event.preventDefault();
      send('app:shortcut', shortcut);
    });
    contents.setWindowOpenHandler(({ url }) => {
      void contents.loadURL(url);
      return { action: 'deny' };
    });
  } else {
    contents.on('will-navigate', (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  }
});

app.whenReady().then(async () => {
  store = new Store(join(app.getPath('userData'), 'config.json'));
  log = new Log(join(app.getPath('userData'), 'logs', 'connections.log'));
  sshTabs = new SshTabs(
    async (sessionId, password) => {
      const session = store.session(sessionId);
      const hostPort = `${session.host}:${session.port ?? 22}`;
      return {
        session,
        opts: {
          password: password ?? (await savedPassword(sessionId)),
          proxyPort: await proxyPortFor(sessionId),
          knownFingerprint: store.hostKey(hostPort),
          onNewHostKey: (fp) => store.trustHostKey(hostPort, fp),
        },
      };
    },
    {
      data: (tabId, text) => send('ssh:data', tabId, text),
      exit: (tabId, reason) => send('ssh:exit', tabId, reason),
      stall: (tabId, stalled) => send('ssh:stall', tabId, stalled),
      stats: (tabId, stats) => send('ssh:stats', tabId, stats),
    },
    log,
  );
  for (const v of store.config().vpns) {
    await electronSession.fromPartition(vpnPartition(v.id)).setProxy({ proxyRules: BLACKHOLE });
  }
  registerIpc();
  createWindow();
});

let quitting = false;
app.on('before-quit', (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  sshTabs?.closeAll();
  for (const t of telnets.values()) t.close();
  void externalEdits.stop();
  void vpn.downAll().finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());

type Handle = (channel: string, fn: (...args: never[]) => unknown) => void;

/** Master password, the password list, and export/import of sessions. */
function registerPasswordIpc(handle: Handle): void {
  const label = (id: string): string => {
    try {
      return store.session(id).name;
    } catch {
      const v = store.config().vpns.find((x) => id.startsWith(`vpn-${x.id}-`));
      return v ? `${v.name} (VPN ${id.slice(id.lastIndexOf('-') + 1)})` : id;
    }
  };
  const status = () => ({
    master: credentials.protectedByMaster(),
    unlocked: credentials.unlocked(),
    saved: store.passwordIds().length,
    firstRun: !store.askedMaster() && !credentials.protectedByMaster(),
  });
  handle('passwords:status', status);
  handle('passwords:askedMaster', () => store.setAskedMaster());
  handle('passwords:enableMaster', async (master: string) => {
    await credentials.enableMaster(master, store.passwordIds());
    store.setAskedMaster();
    log.write('passwords', 'master password turned on');
    return status();
  });
  handle('passwords:disableMaster', async (master: string) => {
    await credentials.disableMaster(master, label);
    log.write('passwords', 'master password turned off, passwords moved to the keyring');
    return status();
  });
  handle('passwords:changeMaster', async (current: string, next: string) => {
    await credentials.changeMaster(current, next);
    log.write('passwords', 'master password changed');
    return status();
  });
  handle('passwords:lock', () => {
    credentials.lock();
    return status();
  });
  /** The saved passwords, shown only after the master password is typed again. */
  handle('passwords:reveal', async (master: string) => {
    const all = await credentials.reveal(master);
    return store
      .config()
      .sessions.filter((s) => all[s.id] !== undefined)
      .map((s) => ({ sessionId: s.id, password: all[s.id]! }));
  });
  handle('passwords:set', async (id: string, pw: string | null) => {
    const s = store.session(id);
    if (pw) await credentials.set(id, s.name, pw);
    else await credentials.delete(id);
    store.setHasPassword(id, !!pw);
  });

  handle(
    'sessions:export',
    async (opts: { passwords: boolean; exportPassword?: string; master?: string }) => {
      const items = store.exportItems();
      const bundle: Bundle = { ...items };
      if (opts.passwords) {
        if (credentials.protectedByMaster()) await credentials.verifyMaster(opts.master ?? '');
        bundle.passwords = {};
        const sessions = new Set(items.sessions.map((s) => s.id));
        for (const id of store.passwordIds().filter((x) => sessions.has(x))) {
          const pw = await credentials.get(id);
          if (pw !== undefined) bundle.passwords[id] = pw;
        }
      }
      const text = await writeExport(bundle, opts.passwords ? opts.exportPassword : undefined);
      const res = await dialog.showSaveDialog(win!, {
        title: 'Export sessions',
        defaultPath: join(app.getPath('documents'), 'mobalinux-sessions.json'),
        filters: [{ name: 'MobaLinux export', extensions: ['json'] }],
      });
      if (res.canceled || !res.filePath) return undefined;
      await writeFile(res.filePath, text, { mode: 0o600 });
      log.write(
        'export',
        `${items.sessions.length} sessions${bundle.passwords ? ' with passwords' : ''}`,
      );
      return {
        file: basename(res.filePath),
        sessions: items.sessions.length,
        passwords: Object.keys(bundle.passwords ?? {}).length,
      };
    },
  );

  handle('sessions:import', async () => {
    const res = await dialog.showOpenDialog(win!, {
      title: 'Import sessions',
      properties: ['openFile'],
      filters: [{ name: 'MobaLinux export', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePaths[0]) return undefined;
    const text = await readFile(res.filePaths[0], 'utf8');
    let bundle: Bundle | undefined;
    if (isEncrypted(text)) {
      for (let retry = false; !bundle; retry = true) {
        const password = await askUser<string>({ kind: 'exportPassword', retry });
        if (password === undefined) return undefined;
        try {
          bundle = await readExport(text, password);
        } catch (err) {
          if (!(err instanceof WrongPassword)) throw err;
        }
      }
    } else bundle = await readExport(text);
    const result = store.importItems(bundle.groups, bundle.sessions);
    let passwords = 0;
    for (const id of result.sessions) {
      const pw = bundle.passwords?.[id];
      if (pw === undefined) continue;
      await credentials.set(id, label(id), pw);
      store.setHasPassword(id, true);
      passwords++;
    }
    log.write('import', `${result.sessions.length} sessions, ${passwords} passwords`);
    return {
      groups: result.groups,
      sessions: result.sessions.length,
      passwords,
      skipped: result.skipped,
    };
  });
}
