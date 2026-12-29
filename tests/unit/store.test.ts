import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../../src/main/store';
import { DEFAULT_SETTINGS } from '../../src/shared/types';

let dir: string;
let file: string;
const make = (): Store => new Store(file);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'moba-store-'));
  file = join(dir, 'sub', 'config.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Store', () => {
  it('starts empty when no file exists', () => {
    expect(make().config()).toEqual({ groups: [], sessions: [], vpns: [] });
  });

  it('persists groups, sessions and vpns across instances', () => {
    const a = make();
    const vpn = a.saveVpn({ name: 'office', kind: 'wireguard', configPath: '/x.conf' });
    const g = a.saveGroup({ name: ' Site A ', vpnId: vpn.id });
    a.saveSession({ name: 'web01', protocol: 'ssh', host: 'h', groupId: g.id });
    const b = make().config();
    expect(b.groups).toEqual([{ id: g.id, name: 'Site A', vpnId: vpn.id }]);
    expect(b.sessions).toHaveLength(1);
    expect(b.vpns[0].name).toBe('office');
  });

  it('writes the file with 0600 permissions', () => {
    make().saveGroup({ name: 'g' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('updates in place when an id is given', () => {
    const s = make();
    const g = s.saveGroup({ name: 'old' });
    s.saveGroup({ id: g.id, name: 'new' });
    expect(s.config().groups).toEqual([{ id: g.id, name: 'new' }]);
  });

  it('rejects invalid input and dangling references', () => {
    const s = make();
    expect(() => s.saveSession({ name: 'x', protocol: 'ssh' })).toThrow(/host/);
    expect(() => s.saveSession({ name: 'x', protocol: 'ssh', host: 'h', groupId: 'nope' })).toThrow(
      /Group/,
    );
    expect(() => s.saveGroup({ name: 'g', vpnId: 'nope' })).toThrow(/VPN/);
  });

  describe('password flags', () => {
    it('tracks which sessions have a keyring password, without storing it', () => {
      const s = make();
      const sess = s.saveSession({ name: 'x', protocol: 'ssh', host: 'h' });
      expect(s.hasPassword(sess.id)).toBe(false);
      s.setHasPassword(sess.id, true);
      expect(make().config().sessions[0].hasPassword).toBe(true);
      s.setHasPassword(sess.id, false);
      expect(s.config().sessions[0].hasPassword).toBe(false);
    });

    it('never persists the hasPassword field sent by the UI', () => {
      const s = make();
      s.saveSession({ name: 'x', protocol: 'ssh', host: 'h', hasPassword: true });
      expect(readFileSync(file, 'utf8')).not.toContain('hasPassword');
      expect(s.config().sessions[0].hasPassword).toBe(false);
    });

    it('forgets the flag when the session is deleted', () => {
      const s = make();
      const sess = s.saveSession({ name: 'x', protocol: 'ssh', host: 'h' });
      s.setHasPassword(sess.id, true);
      s.deleteSession(sess.id);
      expect(readFileSync(file, 'utf8')).not.toContain(sess.id);
    });
  });

  describe('vpn routing', () => {
    it('uses the session VPN, else the group VPN, else none', () => {
      const s = make();
      const a = s.saveVpn({ name: 'a', kind: 'wireguard', configPath: '/a' });
      const b = s.saveVpn({ name: 'b', kind: 'openvpn', configPath: '/b' });
      const g = s.saveGroup({ name: 'g', vpnId: a.id });
      const inherit = s.saveSession({ name: '1', protocol: 'ssh', host: 'h', groupId: g.id });
      const override = s.saveSession({
        name: '2',
        protocol: 'ssh',
        host: 'h',
        groupId: g.id,
        vpnId: b.id,
      });
      const direct = s.saveSession({ name: '3', protocol: 'ssh', host: 'h' });
      expect(s.vpnFor(inherit.id)?.id).toBe(a.id);
      expect(s.vpnFor(override.id)?.id).toBe(b.id);
      expect(s.vpnFor(direct.id)).toBeUndefined();
    });

    it('unlinks a deleted VPN from groups and sessions', () => {
      const s = make();
      const v = s.saveVpn({ name: 'a', kind: 'wireguard', configPath: '/a' });
      const g = s.saveGroup({ name: 'g', vpnId: v.id });
      const sess = s.saveSession({
        name: '1',
        protocol: 'ssh',
        host: 'h',
        groupId: g.id,
        vpnId: v.id,
      });
      s.deleteVpn(v.id);
      expect(s.vpnFor(sess.id)).toBeUndefined();
      expect(s.config().groups[0].vpnId).toBeUndefined();
    });
  });

  it('flags saved L2TP secrets and forgets them with the VPN', () => {
    const s = make();
    const v = s.saveVpn({
      name: 'l2',
      kind: 'l2tp',
      configPath: '/ignored',
      server: ' vpn.example.com ',
      username: 'alice',
      ipsec: true,
      hasPassword: true,
    });
    expect(s.vpn(v.id)).toMatchObject({ configPath: '', server: 'vpn.example.com' });
    expect(s.vpn(v.id).hasPassword).toBeUndefined();
    s.setHasPassword(`vpn-${v.id}-password`, true);
    expect(s.config().vpns[0]).toMatchObject({ hasPassword: true, hasPsk: false });
    s.deleteVpn(v.id);
    expect(s.passwordIds()).toEqual([]);
  });

  it('drops L2TP fields when a VPN becomes another kind', () => {
    const s = make();
    const v = s.saveVpn({ name: 'x', kind: 'l2tp', configPath: '', server: 'h', username: 'u' });
    const w = s.saveVpn({
      id: v.id,
      name: 'x',
      kind: 'wireguard',
      configPath: '/x.conf',
      server: 'h',
    });
    expect(w.server).toBeUndefined();
  });

  it('keeps routes, and drops an empty list', () => {
    const s = make();
    const o = s.saveVpn({ name: 'o', kind: 'openvpn', configPath: '/o', routes: ['10.0.0.0/8'] });
    expect(o.routes).toEqual(['10.0.0.0/8']);
    const w = s.saveVpn({ ...o, kind: 'wireguard' });
    expect(w.routes).toEqual(['10.0.0.0/8']);
    const e = s.saveVpn({ name: 'e', kind: 'openvpn', configPath: '/e', routes: [] });
    expect(e.routes).toBeUndefined();
  });

  it('deletes several sessions and their password flags at once', () => {
    const s = make();
    const [a, b, c] = ['a', 'b', 'c'].map((name) =>
      s.saveSession({ name, protocol: 'ssh', host: 'h' }),
    );
    s.setHasPassword(a.id, true);
    s.setHasPassword(c.id, true);
    s.deleteSessions([a.id, b.id, 'unknown']);
    const again = make();
    expect(again.config().sessions.map((x) => x.name)).toEqual(['c']);
    expect(again.hasPassword(a.id)).toBe(false);
    expect(again.hasPassword(c.id)).toBe(true);
  });

  it('ungroups sessions when their group is deleted', () => {
    const s = make();
    const g = s.saveGroup({ name: 'g' });
    const sess = s.saveSession({ name: '1', protocol: 'ssh', host: 'h', groupId: g.id });
    s.deleteGroup(g.id);
    expect(s.session(sess.id).groupId).toBeUndefined();
  });

  it('remembers host keys', () => {
    const s = make();
    expect(s.hostKey('h:22')).toBeUndefined();
    s.trustHostKey('h:22', 'SHA256:abc');
    expect(make().hostKey('h:22')).toBe('SHA256:abc');
  });

  describe('settings', () => {
    it('has defaults and persists changes', () => {
      const s = make();
      expect(s.settings()).toEqual(DEFAULT_SETTINGS);
      s.saveSettings({ editorCommand: '  code --wait  ', doubleClick: 'external' });
      s.saveSettings({ theme: 'tokyo-night', font: 'Hack', fontSize: 15, uiFont: 'mono' });
      s.saveSettings({ serverStats: false });
      expect(make().settings()).toEqual({
        editorCommand: 'code --wait',
        doubleClick: 'external',
        theme: 'tokyo-night',
        font: 'Hack',
        fontSize: 15,
        uiFont: 'mono',
        serverStats: false,
      });
    });

    it('merges defaults into configs saved by older versions', () => {
      make().saveGroup({ name: 'g' });
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      delete raw.settings;
      delete raw.trustedCerts;
      writeFileSync(file, JSON.stringify(raw));
      expect(make().settings().doubleClick).toBe('builtin');
      expect(make().trustedCert('x:443')).toBeUndefined();
    });

    it('rejects invalid values', () => {
      expect(() => make().saveSettings({ doubleClick: 'triple' as never })).toThrow();
      expect(() => make().saveSettings({ fontSize: 40 })).toThrow(/between 9 and 24/);
      expect(() => make().saveSettings({ fontSize: 12.5 })).toThrow(/between/);
      expect(() => make().saveSettings({ font: 'x"; } body { display:none' })).toThrow(/font/);
      expect(() => make().saveSettings({ theme: '../etc' })).toThrow(/theme/);
      expect(() => make().saveSettings({ uiFont: 'comic' as never })).toThrow();
    });
  });

  it('remembers trusted website certificates per host and port', () => {
    const s = make();
    s.trustCert('10.0.0.1:443', 'sha256/abc');
    expect(make().trustedCert('10.0.0.1:443')).toBe('sha256/abc');
    expect(make().trustedCert('10.0.0.1:8443')).toBeUndefined();
  });

  it('surfaces a corrupt config instead of silently wiping it', () => {
    make().saveGroup({ name: 'g' });
    writeFileSync(file, '{ not json');
    expect(() => make()).toThrow();
  });
});

describe('Store import', () => {
  it('adds new items, updates existing ones, and drops dangling links', () => {
    const s = make();
    const g = s.saveGroup({ name: 'Old name' });
    const existing = s.saveSession({ name: 'old', protocol: 'ssh', host: 'h1', groupId: g.id });
    const res = s.importItems(
      [{ id: g.id, name: 'New name', vpnId: 'not-here' }],
      [
        { id: existing.id, name: 'renamed', protocol: 'ssh', host: 'h2', groupId: g.id },
        { id: 'n1', name: 'fresh', protocol: 'telnet', host: 'sw1', groupId: 'missing-group' },
        { id: 'bad', name: '', protocol: 'ssh', host: 'x' },
      ],
    );
    expect(res).toEqual({ groups: 1, sessions: [existing.id, 'n1'], skipped: ['bad'] });
    const cfg = make().config();
    expect(cfg.groups).toEqual([{ id: g.id, name: 'New name' }]);
    expect(cfg.sessions.find((x) => x.id === existing.id)).toMatchObject({
      name: 'renamed',
      host: 'h2',
    });
    expect(cfg.sessions.find((x) => x.id === 'n1')?.groupId).toBeUndefined();
  });
});
