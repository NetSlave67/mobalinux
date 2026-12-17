import { describe, expect, it } from 'vitest';
import { addressToUrl } from '../../src/shared/address';

describe('addressToUrl', () => {
  it('keeps full URLs', () => {
    expect(addressToUrl(' http://10.0.0.1:8080/x ')).toBe('http://10.0.0.1:8080/x');
    expect(addressToUrl('HTTPS://example.com')).toBe('HTTPS://example.com');
  });

  it('adds https to host names, addresses and ports', () => {
    expect(addressToUrl('example.com')).toBe('https://example.com');
    expect(addressToUrl('192.168.1.1/admin')).toBe('https://192.168.1.1/admin');
    expect(addressToUrl('router:8443')).toBe('https://router:8443');
    expect(addressToUrl('localhost')).toBe('https://localhost');
    expect(addressToUrl('[fe80::1]')).toBe('https://[fe80::1]');
  });

  it('searches for anything else', () => {
    expect(addressToUrl('mikrotik l2tp setup')).toBe(
      'https://duckduckgo.com/?q=mikrotik%20l2tp%20setup',
    );
    expect(addressToUrl('manjaro')).toBe('https://duckduckgo.com/?q=manjaro');
  });

  it('never runs scripts typed in the bar', () => {
    expect(addressToUrl('javascript:alert(1)')).toMatch(/^https:\/\//);
  });
});
