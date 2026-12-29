import type {
  Config,
  EditorChoice,
  InstallPlan,
  Group,
  RemoteEntry,
  ServerStats,
  Session,
  Settings,
  VpnProfile,
  VpnStatus,
} from './types';

type Input<T extends { id: string }> = Omit<T, 'id'> & { id?: string };

export interface TransferProgress {
  file: string;
  done: number;
  total: number;
}

export type PromptRequest =
  | {
      kind: 'cert';
      host: string;
      error: string;
      subject: string;
      issuer: string;
      validUntil: number;
      fingerprint: string;
      /** A different certificate was trusted for this host before. */
      changed: boolean;
    }
  | { kind: 'login'; host: string; realm: string }
  /** The saved passwords are locked; retry: the last master password was wrong. */
  | { kind: 'unlock'; retry: boolean }
  /** An import file is encrypted; retry: the last password was wrong. */
  | { kind: 'exportPassword'; retry: boolean };

export interface PasswordStatus {
  /** A master password protects the saved passwords (else they are in the keyring). */
  master: boolean;
  unlocked: boolean;
  /** How many sessions have a saved password. */
  saved: number;
  /** Never asked whether to set a master password (first start). */
  firstRun: boolean;
}

export interface ExportResult {
  file: string;
  sessions: number;
  passwords: number;
}

export interface ImportResult {
  groups: number;
  sessions: number;
  passwords: number;
  /** Names of items that were not valid and were left out. */
  skipped: string[];
}

/** Surface exposed to the renderer as window.moba (see preload). */
export interface MobaApi {
  config(): Promise<Config>;
  saveGroup(g: Input<Group>): Promise<Group>;
  deleteGroup(id: string): Promise<void>;
  saveSession(s: Input<Session>, password?: string | null): Promise<Session>;
  deleteSession(id: string): Promise<void>;
  /** Deletes several sessions and their saved passwords. */
  deleteSessions(ids: string[]): Promise<void>;
  /** What this computer still lacks to connect the VPN: a message for offerInstall. */
  vpnCheck(id: string): Promise<string | undefined>;
  /** L2TP secrets: undefined keeps the saved one, null removes it. */
  saveVpn(
    v: Input<VpnProfile>,
    secrets?: { password?: string | null; psk?: string | null },
  ): Promise<VpnProfile>;
  deleteVpn(id: string): Promise<void>;
  pickFile(title: string): Promise<string | undefined>;

  vpnStatus(): Promise<VpnStatus[]>;
  vpnUp(id: string): Promise<void>;
  vpnDown(id: string): Promise<void>;
  onVpnStatus(cb: (s: VpnStatus) => void): void;

  /**
   * password: used for this connection only, e.g. when none is saved.
   * tabId: reconnect an existing tab, keeping its editors and file panel.
   */
  sshOpen(
    sessionId: string,
    cols: number,
    rows: number,
    password?: string,
    tabId?: string,
  ): Promise<string>;
  /** A shell on this computer; shares the terminal calls below. */
  /** vpnId: a shell inside that VPN's network. */
  localOpen(cols: number, rows: number, tabId?: string, vpnId?: string): Promise<string>;

  /** A browser tab that isn't a saved session. */
  webBlank(vpnId?: string): Promise<{ partition: string; url: string }>;
  clipboardRead(): Promise<string>;
  /** An app shortcut pressed while a web page had the focus. */
  onShortcut(cb: (name: 'terminal' | 'browser') => void): void;
  clipboardWrite(text: string): Promise<void>;

  /** What installing a missing feature's packages would run. */
  installPlan(feature: string): Promise<InstallPlan>;
  /** Installs them, asking for the admin password. */
  installPackages(feature: string): Promise<void>;
  sshWrite(tabId: string, data: string): void;
  sshResize(tabId: string, cols: number, rows: number): void;
  sshClose(tabId: string): void;
  onSshData(cb: (tabId: string, data: string) => void): void;
  onSshExit(cb: (tabId: string, reason: string) => void): void;
  /** The server stopped answering for a while (true), or answers again (false). */
  onSshStall(cb: (tabId: string, stalled: boolean) => void): void;
  /** Turns the stats bar's sampling on or off for an SSH tab. */
  sshStats(tabId: string, on: boolean): void;
  /** null: the device doesn't support stats. */
  onSshStats(cb: (tabId: string, stats: ServerStats | null) => void): void;

  sftpHome(tabId: string): Promise<string>;
  sftpList(tabId: string, dir: string): Promise<RemoteEntry[]>;
  sftpRead(tabId: string, path: string): Promise<string>;
  sftpWrite(tabId: string, path: string, content: string): Promise<void>;
  /** Creates an empty file; resolves to its path. */
  sftpNewFile(tabId: string, dir: string, name: string): Promise<string>;
  sftpMkdir(tabId: string, dir: string, name: string): Promise<void>;
  sftpRename(tabId: string, dir: string, from: string, to: string): Promise<void>;
  sftpDelete(tabId: string, dir: string, entry: RemoteEntry): Promise<void>;
  /** Asks where to save (a folder when isDir); resolves to the local path, or undefined. */
  sftpDownload(tabId: string, remotePath: string, isDir?: boolean): Promise<string | undefined>;
  /** Uploads local files/folders, or asks for them; resolves to the number uploaded. */
  sftpUpload(tabId: string, dir: string, localPaths?: string[], folders?: boolean): Promise<number>;
  /** Opens a copy in the desktop's default app and uploads it whenever it is saved. */
  sftpOpenExternal(tabId: string, remotePath: string): Promise<string>;
  onSftpProgress(cb: (tabId: string, p: TransferProgress) => void): void;
  /** A file edited in an external app was uploaded (or failed, with a message). */
  onSftpSynced(cb: (tabId: string, remotePath: string, error?: string) => void): void;
  /** Local path of a file dropped from the desktop. */
  pathForFile(file: File): string;

  /** Telnet tabs share the terminal calls (sshWrite, sshResize, sshClose, events). */
  telnetOpen(sessionId: string, cols: number, rows: number, tabId?: string): Promise<string>;

  settings(): Promise<Settings>;
  saveSettings(patch: Partial<Settings>): Promise<Settings>;
  editors(): Promise<EditorChoice[]>;
  /** Installed monospace font families. */
  fonts(): Promise<string[]>;
  /** Questions from the main process (certificates, website logins). */
  onPrompt(cb: (id: number, request: PromptRequest) => void): void;
  answerPrompt(id: number, answer: unknown): Promise<void>;

  passwordStatus(): Promise<PasswordStatus>;
  /** Remembers that the first-run master password question was answered. */
  markAskedMaster(): Promise<void>;
  enableMaster(master: string): Promise<PasswordStatus>;
  /** Moves the passwords back into the desktop keyring. */
  disableMaster(master: string): Promise<PasswordStatus>;
  changeMaster(current: string, next: string): Promise<PasswordStatus>;
  lockPasswords(): Promise<PasswordStatus>;
  /** Every saved password; needs the master password even when unlocked. */
  revealPasswords(master: string): Promise<{ sessionId: string; password: string }[]>;
  /** null removes the saved password. */
  setPassword(sessionId: string, password: string | null): Promise<void>;
  /** Undefined when the save dialog was cancelled. */
  exportSessions(opts: {
    passwords: boolean;
    exportPassword?: string;
    master?: string;
  }): Promise<ExportResult | undefined>;
  /** Undefined when cancelled. */
  importSessions(): Promise<ImportResult | undefined>;

  rdpOpen(sessionId: string): Promise<void>;
  webOpen(sessionId: string): Promise<{ partition: string; url: string }>;
}
