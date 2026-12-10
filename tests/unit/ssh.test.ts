import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { describeError, expandHome, fingerprint } from '../../src/main/ssh';

describe('fingerprint', () => {
  it('matches the OpenSSH SHA256 format (base64, no padding)', () => {
    const key = Buffer.from('host-key-bytes');
    const b64 = createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
    expect(fingerprint(key)).toBe(`SHA256:${b64}`);
    expect(fingerprint(key)).not.toMatch(/=$/);
  });
});

describe('expandHome', () => {
  it('expands only a leading ~', () => {
    expect(expandHome('~/.ssh/id_ed25519')).toBe(`${homedir()}/.ssh/id_ed25519`);
    expect(expandHome('~')).toBe(homedir());
    expect(expandHome('/abs/~/key')).toBe('/abs/~/key');
    expect(expandHome('~other/key')).toBe('~other/key');
  });
});

describe('describeError', () => {
  const err = (message: string, extra: Record<string, string> = {}) =>
    Object.assign(new Error(message), extra);

  it.each([
    [err('Keepalive timeout', { level: 'client-timeout' }), /stopped answering keepalives/],
    [err('read ECONNRESET', { code: 'ECONNRESET' }), /reset/],
    [err('Timed out while waiting for handshake', { level: 'client-timeout' }), /timed out/],
    [err('connect EHOSTUNREACH', { code: 'EHOSTUNREACH' }), /unreachable/],
    [err('Something odd'), /^Something odd$/],
  ])('%s', (e, expected) => expect(describeError(e)).toMatch(expected));
});
