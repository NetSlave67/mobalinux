import { describe, expect, it } from 'vitest';
import { validateGroup, validateSession, validateVpn } from '../../src/shared/validate';

describe('validateGroup', () => {
  it('requires a name', () => {
    expect(() => validateGroup({ name: '  ' })).toThrow(/name/);
    expect(() => validateGroup({ name: 'Site A' })).not.toThrow();
  });
});

describe('validateSession', () => {
  const ssh = { name: 'web01', protocol: 'ssh' as const, host: '10.0.0.5' };

  it('accepts minimal ssh, rdp and web sessions', () => {
    expect(() => validateSession(ssh)).not.toThrow();
    expect(() => validateSession({ ...ssh, protocol: 'rdp', port: 3390 })).not.toThrow();
    expect(() => validateSession({ ...ssh, protocol: 'telnet' })).not.toThrow();
    expect(() => validateSession({ name: 'sw', protocol: 'telnet' })).toThrow(/host/);
    expect(() =>
      validateSession({ name: 'nas', protocol: 'web', url: 'https://nas.lan' }),
    ).not.toThrow();
  });

  it.each(['host.example.com', '192.168.1.1', '[fe80::1]', 'fe80::1', 'my_host'])(
    'accepts host %s',
    (host) => {
      expect(() => validateSession({ ...ssh, host })).not.toThrow();
    },
  );

  it.each(['', 'bad host', 'a;rm -rf', 'host/path'])('rejects host %j', (host) => {
    expect(() => validateSession({ ...ssh, host })).toThrow(/host/);
  });

  it.each([0, 65536, 22.5, -1])('rejects port %d', (port) => {
    expect(() => validateSession({ ...ssh, port })).toThrow(/Port/);
  });

  it('rejects unknown protocols and missing names', () => {
    expect(() => validateSession({ ...ssh, protocol: 'vnc' as never })).toThrow(/protocol/);
    expect(() => validateSession({ ...ssh, name: '' })).toThrow(/name/);
  });

  it('rejects whitespace in usernames', () => {
    expect(() => validateSession({ ...ssh, username: 'a b' })).toThrow(/Username/);
  });

  it.each(['', 'nas.lan', 'ftp://x', 'javascript:alert(1)', 'file:///etc/passwd'])(
    'rejects web url %j',
    (url) => {
      expect(() => validateSession({ name: 'x', protocol: 'web', url })).toThrow(/URL/);
    },
  );
});

describe('validateVpn', () => {
  it('requires name, known kind and absolute config path', () => {
    const ok = { name: 'office', kind: 'wireguard' as const, configPath: '/etc/wg/office.conf' };
    expect(() => validateVpn(ok)).not.toThrow();
    expect(() => validateVpn({ ...ok, name: '' })).toThrow(/name/);
    expect(() => validateVpn({ ...ok, kind: 'ipsec' as never })).toThrow(/type/);
    expect(() => validateVpn({ ...ok, configPath: 'office.conf' })).toThrow(/absolute/);
  });

  it('needs a server and username for L2TP, not a config file', () => {
    const ok = {
      name: 'office',
      kind: 'l2tp' as const,
      configPath: '',
      server: 'vpn.example.com',
      username: 'alice',
      ipsec: true,
    };
    expect(() => validateVpn(ok)).not.toThrow();
    expect(() => validateVpn({ ...ok, server: '203.0.113.7' })).not.toThrow();
    expect(() => validateVpn({ ...ok, server: '' })).toThrow(/server/);
    expect(() => validateVpn({ ...ok, server: 'a b; rm' })).toThrow(/server/);
    expect(() => validateVpn({ ...ok, username: '' })).toThrow(/sername/);
    expect(() => validateVpn({ ...ok, username: 'a\nb' })).toThrow(/sername/);
  });

  it('accepts only IPv4 networks as routes', () => {
    const ok = { name: 'office', kind: 'openvpn' as const, configPath: '/o.ovpn' };
    expect(() => validateVpn({ ...ok, routes: ['10.0.0.0/8', '192.168.1.10'] })).not.toThrow();
    for (const bad of ['10.0.0.0/33', '256.1.1.1', '10.0.0', 'a; rm -rf ~', '10.0.0.0/8 x']) {
      expect(() => validateVpn({ ...ok, routes: [bad] })).toThrow(/network/);
    }
  });
});
