import { PROTOCOLS, type Group, type Session, type VpnProfile } from './types';

export class ValidationError extends Error {}

function fail(message: string): never {
  throw new ValidationError(message);
}

const HOST = /^[a-zA-Z0-9.\-:[\]_]+$/;

export function validateGroup(g: Partial<Group>): void {
  if (!g.name?.trim()) fail('Group name is required');
}

export function validateSession(s: Partial<Session>): void {
  if (!s.name?.trim()) fail('Session name is required');
  if (!PROTOCOLS.includes(s.protocol as Session['protocol'])) {
    fail(`Unknown protocol: ${String(s.protocol)}`);
  }
  if (s.protocol === 'web') {
    let url: URL;
    try {
      url = new URL(s.url ?? '');
    } catch {
      fail('A valid URL is required');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('URL must be http or https');
    return;
  }
  if (!s.host || !HOST.test(s.host)) fail('A valid host is required');
  if (s.port !== undefined && (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535)) {
    fail('Port must be between 1 and 65535');
  }
  if (s.username && /[\s\n]/.test(s.username)) fail('Username cannot contain whitespace');
}

export function validateVpn(v: Partial<VpnProfile>): void {
  if (!v.name?.trim()) fail('VPN name is required');
  if (v.kind !== 'wireguard' && v.kind !== 'openvpn' && v.kind !== 'l2tp') {
    fail('VPN type must be WireGuard, OpenVPN or L2TP');
  }
  if (v.kind === 'l2tp') {
    if (!v.server || !HOST.test(v.server)) fail('A valid L2TP server name or address is required');
    if (!v.username?.trim()) fail('L2TP username is required');
    if (/[\n\r]/.test(v.username)) fail('Username must be one line');
  } else if (!v.configPath?.startsWith('/')) fail('VPN config must be an absolute path');
  for (const r of v.routes ?? []) {
    if (!isCidr(r)) fail(`"${r}" is not a network such as 10.0.0.0/8 or 192.168.1.10`);
  }
}

/** An IPv4 address or network: 10.1.2.3, 10.0.0.0/8. */
export function isCidr(text: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(text);
  return !!m && m.slice(1, 5).every((n) => Number(n) <= 255) && Number(m[5] ?? 32) <= 32;
}
