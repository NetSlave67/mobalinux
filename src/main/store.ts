import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SETTINGS,
  type Config,
  type Group,
  type Session,
  type Settings,
  type VpnProfile,
  vpnSecretId,
} from '../shared/types';
import { validateGroup, validateSession, validateVpn } from '../shared/validate';

interface Data extends Config {
  version: 1;
  /** Sessions with a password in the system keyring (see secrets.ts). */
  passwords: string[];
  knownHosts: Record<string, string>;
  /** Website certificates the user chose to trust: "host:port" -> fingerprint. */
  trustedCerts: Record<string, string>;
  settings: Settings;
  /** The first-run question about a master password was answered (set or declined). */
  askedMaster?: boolean;
}

type Input<T extends { id: string }> = Omit<T, 'id'> & { id?: string };

const empty = (): Data => ({
  version: 1,
  groups: [],
  sessions: [],
  vpns: [],
  passwords: [],
  knownHosts: {},
  trustedCerts: {},
  settings: { ...DEFAULT_SETTINGS },
});

function upsert<T extends { id: string }>(list: T[], item: Input<T>): T {
  const saved = { ...item, id: item.id ?? randomUUID() } as T;
  const i = list.findIndex((x) => x.id === saved.id);
  if (i === -1) list.push(saved);
  else list[i] = saved;
  return saved;
}

export class Store {
  private data: Data;

  constructor(private readonly file: string) {
    this.data = this.load();
  }

  private load(): Data {
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      return { ...empty(), ...saved, settings: { ...DEFAULT_SETTINGS, ...saved.settings } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty();
      throw err;
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  config(): Config {
    const { groups, sessions, vpns } = this.data;
    return structuredClone({
      groups,
      sessions: sessions.map((s) => ({ ...s, hasPassword: this.data.passwords.includes(s.id) })),
      vpns: vpns.map((v) => ({
        ...v,
        hasPassword: this.data.passwords.includes(vpnSecretId(v.id, 'password')),
        hasPsk: this.data.passwords.includes(vpnSecretId(v.id, 'psk')),
      })),
    });
  }

  saveGroup(input: Input<Group>): Group {
    validateGroup(input);
    if (input.vpnId) this.requireVpn(input.vpnId);
    const group = upsert(this.data.groups, { ...input, name: input.name.trim() });
    this.persist();
    return group;
  }

  deleteGroup(id: string): void {
    this.data.groups = this.data.groups.filter((g) => g.id !== id);
    for (const s of this.data.sessions) if (s.groupId === id) delete s.groupId;
    this.persist();
  }

  saveSession(input: Input<Session>): Session {
    validateSession(input);
    if (input.groupId && !this.data.groups.some((g) => g.id === input.groupId)) {
      throw new Error('Group does not exist');
    }
    if (input.vpnId) this.requireVpn(input.vpnId);
    const clean = { ...input, name: input.name.trim() };
    delete clean.hasPassword;
    const session = upsert(this.data.sessions, clean);
    this.persist();
    return session;
  }

  deleteSession(id: string): void {
    this.deleteSessions([id]);
  }

  /** Deletes several sessions in one write. Unknown ids are ignored. */
  deleteSessions(ids: string[]): void {
    const gone = new Set(ids);
    this.data.sessions = this.data.sessions.filter((s) => !gone.has(s.id));
    this.data.passwords = this.data.passwords.filter((x) => !gone.has(x));
    this.persist();
  }

  /**
   * Adds imported groups and sessions in one write. Items with an id that already exists
   * are updated (re-importing a backup restores it). Links to VPNs or groups this computer
   * doesn't have are dropped; invalid sessions are skipped and named in the result.
   */
  importItems(
    groups: Group[],
    sessions: Session[],
  ): { groups: number; sessions: string[]; skipped: string[] } {
    const hasVpn = (id?: string): boolean => !!id && this.data.vpns.some((v) => v.id === id);
    let groupCount = 0;
    const skipped: string[] = [];
    for (const g of groups) {
      try {
        const item = { ...g, name: String(g.name ?? '').trim() };
        if (!hasVpn(item.vpnId)) delete item.vpnId;
        validateGroup(item);
        upsert(this.data.groups, item);
        groupCount++;
      } catch {
        skipped.push(`group ${String(g.name || g.id)}`);
      }
    }
    const imported: string[] = [];
    for (const s of sessions) {
      try {
        const item = { ...s, name: String(s.name ?? '').trim() };
        if (!hasVpn(item.vpnId)) delete item.vpnId;
        if (item.groupId && !this.data.groups.some((g) => g.id === item.groupId)) {
          delete item.groupId;
        }
        validateSession(item);
        upsert(this.data.sessions, item);
        imported.push(item.id);
      } catch {
        skipped.push(String(s.name || s.id));
      }
    }
    this.persist();
    return { groups: groupCount, sessions: imported, skipped };
  }

  /** Groups and sessions as they are saved, for export. */
  exportItems(): { groups: Group[]; sessions: Session[] } {
    return structuredClone({ groups: this.data.groups, sessions: this.data.sessions });
  }

  askedMaster(): boolean {
    return !!this.data.askedMaster;
  }

  setAskedMaster(): void {
    this.data.askedMaster = true;
    this.persist();
  }

  passwordIds(): string[] {
    return [...this.data.passwords];
  }

  saveVpn(input: Input<VpnProfile>): VpnProfile {
    const clean = { ...input, name: input.name.trim() };
    delete clean.hasPassword;
    delete clean.hasPsk;
    if (clean.kind === 'l2tp') {
      clean.server = clean.server?.trim();
      clean.configPath = '';
    } else {
      for (const k of ['server', 'username', 'ipsec'] as const) delete clean[k];
    }
    // WireGuard's networks are the config's AllowedIPs.
    if (clean.kind === 'wireguard' || !clean.routes?.length) delete clean.routes;
    validateVpn(clean);
    const vpn = upsert(this.data.vpns, clean);
    this.persist();
    return vpn;
  }

  deleteVpn(id: string): void {
    this.data.vpns = this.data.vpns.filter((v) => v.id !== id);
    const secrets = [vpnSecretId(id, 'password'), vpnSecretId(id, 'psk')];
    this.data.passwords = this.data.passwords.filter((x) => !secrets.includes(x));
    for (const item of [...this.data.groups, ...this.data.sessions]) {
      if (item.vpnId === id) delete item.vpnId;
    }
    this.persist();
  }

  session(id: string): Session {
    const s = this.data.sessions.find((x) => x.id === id);
    if (!s) throw new Error('Session not found');
    return structuredClone(s);
  }

  vpn(id: string): VpnProfile {
    return structuredClone(this.requireVpn(id));
  }

  hasPassword(sessionId: string): boolean {
    return this.data.passwords.includes(sessionId);
  }

  setHasPassword(sessionId: string, has: boolean): void {
    this.data.passwords = this.data.passwords.filter((x) => x !== sessionId);
    if (has) this.data.passwords.push(sessionId);
    this.persist();
  }

  /** The VPN a session must use: its own, else its group's. */
  vpnFor(sessionId: string): VpnProfile | undefined {
    const s = this.session(sessionId);
    const group = this.data.groups.find((g) => g.id === s.groupId);
    const id = s.vpnId ?? group?.vpnId;
    return id ? this.vpn(id) : undefined;
  }

  hostKey(hostPort: string): string | undefined {
    return this.data.knownHosts[hostPort];
  }

  trustHostKey(hostPort: string, fingerprint: string): void {
    this.data.knownHosts[hostPort] = fingerprint;
    this.persist();
  }

  settings(): Settings {
    return { ...this.data.settings };
  }

  saveSettings(patch: Partial<Settings>): Settings {
    const next = { ...this.data.settings, ...patch };
    if (next.doubleClick !== 'builtin' && next.doubleClick !== 'external') {
      throw new Error('Invalid double-click action');
    }
    next.editorCommand = String(next.editorCommand ?? '').trim();
    if (!/^[a-z0-9-]{1,40}$/.test(String(next.theme))) throw new Error('Invalid theme');
    next.font = String(next.font ?? '').trim();
    if (!/^[\w .+-]{1,80}$/.test(next.font)) throw new Error('Invalid font name');
    if (!Number.isInteger(next.fontSize) || next.fontSize < 9 || next.fontSize > 24) {
      throw new Error('Font size must be between 9 and 24');
    }
    next.serverStats = next.serverStats !== false;
    if (next.uiFont !== 'system' && next.uiFont !== 'mono')
      throw new Error('Invalid interface font');
    this.data.settings = next;
    this.persist();
    return { ...next };
  }

  trustedCert(hostPort: string): string | undefined {
    return this.data.trustedCerts[hostPort];
  }

  trustCert(hostPort: string, fingerprint: string): void {
    this.data.trustedCerts[hostPort] = fingerprint;
    this.persist();
  }

  private requireVpn(id: string): VpnProfile {
    const v = this.data.vpns.find((x) => x.id === id);
    if (!v) throw new Error('VPN profile does not exist');
    return v;
  }
}
