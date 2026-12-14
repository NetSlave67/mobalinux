export type Protocol = 'ssh' | 'telnet' | 'rdp' | 'web';
export const PROTOCOLS: readonly Protocol[] = ['ssh', 'telnet', 'rdp', 'web'];
export type VpnKind = 'wireguard' | 'openvpn';
export type VpnState = 'down' | 'connecting' | 'up' | 'error';

export interface Group {
  id: string;
  name: string;
  /** Every session in the group is routed through this VPN unless it sets its own. */
  vpnId?: string;
}

export interface Session {
  id: string;
  name: string;
  protocol: Protocol;
  groupId?: string;
  vpnId?: string;
  host?: string;
  port?: number;
  username?: string;
  keyPath?: string;
  url?: string;
  hasPassword?: boolean;
}

export interface VpnProfile {
  id: string;
  name: string;
  kind: VpnKind;
  configPath: string;
}

export interface Config {
  groups: Group[];
  sessions: Session[];
  vpns: VpnProfile[];
}

export interface VpnStatus {
  id: string;
  state: VpnState;
  port?: number;
  error?: string;
}

export const DEFAULT_PORTS: Record<Protocol, number | undefined> = {
  ssh: 22,
  telnet: 23,
  rdp: 3389,
  web: undefined,
};

export interface RemoteEntry {
  name: string;
  type: 'dir' | 'file' | 'link';
  /** True for symlinks, even when type says what they point to. */
  link?: boolean;
  size: number;
  /** Seconds since the epoch. */
  mtime: number;
  mode: number;
}

export interface Settings {
  /** Command used for "Open in my editor"; empty means the desktop's default app. */
  editorCommand: string;
  /** What double-clicking a file in the file panel does. */
  doubleClick: 'builtin' | 'external';
  /** Colour theme id (see shared/themes.ts). */
  theme: string;
  /** Font family for terminals and the editor. */
  font: string;
  /** Font size in px for terminals and the editor. */
  fontSize: number;
  /** Whether the rest of the interface uses the system font or the terminal font. */
  uiFont: 'system' | 'mono';
  /** Show CPU, memory, disk and network of Linux and RouterOS servers under SSH terminals. */
  serverStats: boolean;
}

/** One sample for the stats bar; fields a device doesn't report are left out. */
export interface ServerStats {
  kind: 'linux' | 'routeros';
  /** Percent. */
  cpu?: number;
  /** Bytes. */
  memUsed?: number;
  memTotal?: number;
  /** Bytes, of the root file system (Linux) or the flash (RouterOS). */
  diskUsed?: number;
  diskTotal?: number;
  load?: number;
  /** Seconds. */
  uptime?: number;
  /** Bytes per second, all interfaces but loopback. */
  rx?: number;
  tx?: number;
}

export const DEFAULT_SETTINGS: Settings = {
  editorCommand: '',
  doubleClick: 'builtin',
  theme: 'classic',
  font: 'JetBrains Mono',
  fontSize: 13,
  uiFont: 'system',
  serverStats: true,
};

/** A choice offered in settings for the external editor. */
export interface EditorChoice {
  label: string;
  command: string;
}
