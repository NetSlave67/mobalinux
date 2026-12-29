export type Protocol = 'ssh' | 'telnet' | 'rdp' | 'web';
export const PROTOCOLS: readonly Protocol[] = ['ssh', 'telnet', 'rdp', 'web'];
export type VpnKind = 'wireguard' | 'openvpn' | 'l2tp';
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
  /** WireGuard and OpenVPN: the config file. Empty for L2TP. */
  configPath: string;
  /** L2TP: server name or address. */
  server?: string;
  /** L2TP: PPP username. */
  username?: string;
  /** L2TP: protect the tunnel with IPsec (pre-shared key). False means plain L2TP. */
  ipsec?: boolean;
  /** L2TP: a password / pre-shared key is saved (keyring or vault), set by the main process. */
  hasPassword?: boolean;
  hasPsk?: boolean;
  /**
   * L2TP and OpenVPN: only these IPv4 networks (CIDR) go through the tunnel; the rest of the
   * VPN's terminals and tabs go out directly. Empty: everything (OpenVPN: what the server
   * pushes).
   */
  routes?: string[];
}

/** Keyring/vault ids for an L2TP profile's secrets. */
export type VpnSecret = 'password' | 'psk';
export const vpnSecretId = (vpnId: string, which: VpnSecret): string => `vpn-${vpnId}-${which}`;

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

/** System packages MobaLinux can install for a feature (see src/main/packages.ts). */
export interface InstallPlan {
  feature: string;
  /** What it is for, e.g. "FreeRDP 3 (RDP sessions)". */
  name: string;
  /** The command that will run, shown first; absent when it can't be installed from here. */
  command?: string;
  /** Why it can't be installed from here. */
  manual?: string;
}
